// The side chat (#1271; docs/projects.md 6.7, decision 34): a conversation beside a project's orchestrator in which the
// person asks about the project. It is given what the orchestrator knows, it can read and do nothing else, and nothing
// asked or answered in it reaches the orchestrator or any other agent.
//
// It is a conversation of its own kind: its record has `sideChat: { projectId }` and no `agentId`, `projectId`, `parent`
// or `chat`. So everything that reads `projectId` (a project's tools and sections, its news, its lists) leaves it out by
// construction, and only what looks for conversations *without* a `projectId` must be taught to pass it by
// (carryover.ts). Its tools are fixed (`sideChatTools`, which main.ts gives it in place of an agent's), none of which
// writes, hands over, asks or waits, so it can start nothing and put nothing under Needs you.
//
// What it is given:
// - the `side_chat` section: who it is, and the project's rules and notes as the orchestrator is given them;
// - before each question, a brief (`pi2.sideChatBrief`), made in the commit that places the question (main.ts's
//   `placeInput` setting calls `placeSideChatInput`): the state block made fresh, the orchestrator's standing, its
//   latest summary once, and its turns since what this side chat was given last (`pi2.sideChatGiven`).
//
// A commit that places an input may read documents but not tables (engine/scripts/patch-inputs.ts), and the brief needs
// the orchestrator's entries. So once a side chat opens or is asked, this file follows its project's current
// conversation with its orchestrator as it is committed (`followed`): the entries since its latest summary, each kept as the line the brief writes for it, read once
// from the store as the conversation is first followed and then from each commit. The brief reads that, and documents.
//
// Everything a brief or `project_read` gives from a transcript or a report is masked as a phone's copy is (`maskKeys`,
// devices.ts): key shapes, and the values of the secrets the engine knows, masked as it is given, then cut.

import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
	type AgentChange,
	AgentDoc,
	type CommitChange,
	type Conversation,
	type ConversationId,
	defineDoc,
	defineTool,
	type EntryRecord,
	InboxDoc,
	ResetEntry,
	type RunFailure,
	section,
	type SubmissionId,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolRegistration,
	type Tx,
} from "@earendil-works/pi-durable";
import { arr, int, obj, opt, str } from "@earendil-works/pi-schema";
import { DEVICE_BANNER_PARAMS, deviceCarryOnShape, deviceConversationParams, type DevicePath, modelRef, ONLY_ON_THE_MAC } from "./answers.ts";
import type { Client } from "./clients.ts";
import { readUserEntryData, USER_ENTRY_KIND } from "./attachments.ts";
import { deviceHolds, maskKeys } from "./devices.ts";
import type { Host } from "./extensions.ts";
import type { Engine, Feature } from "./features.ts";
import { pullLines } from "./github.ts";
import { Memory, type MemoryDoc } from "./knowledge.ts";
import { sideChatFileRoot } from "./look.ts";
import { CATCH_UP_ENTRY, orchestratorStanding, STATE_ENTRY, type Standing, stateNow } from "./orchestrator.ts";
import { projectNotesFor } from "./projectnotes.ts";
import { projectRulesSection } from "./projectrules.ts";
import { allProjects, type Project, PROJECT_ARCHIVED, Projects, type ProjectsDoc, reloadProjects, type SideChatChosen, type SideChatModel, setSideChatModel, sideChatModelsOf } from "./projects.ts";
import { heldChoice, RETIRED_LOCAL_PROVIDER } from "./defaultmodel.ts";
import { defaultThinking } from "./providers.ts";
import { testSwitch } from "./testswitches.ts";
import { reportAsRead } from "./reports.ts";
import { deviceDefaultRefusal, MODEL_NOT_OFFERED } from "./settingsrequests.ts";
import { type AgentProfile, Library, type Meta, type ModelRef } from "./state.ts";
import { listSubChats } from "./subchats.ts";
import { WAKE_ENTRY, wakeMarker } from "./wakes.ts";
import { readWork } from "./work.ts";

// ---- What a side chat is

/** The brief's entry: `{ at, conversation }`, read by the model just before the question it is in front of (6.7). */
export const BRIEF_ENTRY = "pi2.sideChatBrief";
export const SIDE_CHAT_TITLE = "Side chat";
/** The tools a side chat can have, by name. At use the engine also checks the orchestrator's file access. */
export const sideChatTools = (files: boolean): string[] => files ? ["read", "list_files", "find_files", "search_files", "project_read"] : ["project_read"];

export const isSideChat = (meta: Meta | undefined): boolean => meta?.sideChat !== undefined;
/** Without a recorded fence, a side chat's earlier reads are the Mac's alone, even after Put Away or Delete. */
export const isLegacySideChat = (meta: Meta | undefined): boolean => meta?.sideChat !== undefined && meta.sideChat.root === undefined;

export function isLegacySideChatId(id: unknown): boolean {
	return typeof id === "number" && Number.isSafeInteger(id) && isLegacySideChat(engine?.library().conversations[String(id)]);
}

export const isOpenSideChat = (meta: Meta | undefined): boolean => meta?.sideChat !== undefined && meta.deleted !== true && meta.archivedAt === undefined;

/** No files without a folder, when the agent or its current conversation lacks file reach, or when the file-tool group is off. */
export const sideChatFileAccess = (files: boolean, agent: AgentProfile | undefined, current: Meta | undefined): boolean =>
	files && agent !== undefined && agent.removedAt === undefined && agent.access !== "none" && current?.access !== "none" && !agent.toolsOff?.includes("files");

/** Checked both before a device looks up a submission and before any handler acts on one. SQLite can coerce IDs. */
export const isSubmissionId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

export function isOpenSideChatId(id: unknown): boolean {
	return typeof id === "number" && Number.isSafeInteger(id) && isOpenSideChat(engine?.library().conversations[String(id)]);
}

/** What this side chat was last given of the orchestrator's conversation: which one, its summary, and its last entry (6.7). */
type Given = { conversation: number | null; summary: number | null; through: number | null; reset?: number; pendingReset?: number };
const nothingGiven = () => ({ conversation: null, summary: null, through: null });
export const SideChatGiven = defineDoc<Given>({
	kind: "pi2.sideChatGiven",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: nothingGiven,
	checkpointWhen: () => true,
});

/** A reset ends the context that had the earlier briefs, though its transcript and documents survive. */
export async function resetSideChat(conv: Conversation, note: string | undefined, context: Context): Promise<void> {
	const model = note === undefined ? {} : { model: [{ role: "user" as const, content: note, timestamp: Date.now() }] };
	await conv.commit(async (tx) => {
		const reset = await conv.submit(tx, { type: "write", entry: { kind: ResetEntry.kind, head: "self", ...model } });
		const inbox = await tx.doc(InboxDoc, conv.id);
		const given = await tx.doc(SideChatGiven, conv.id);
		// A queued reset may leave the inbox at a boundary with no question, even before an engine restart.
		if (inbox.items.some((item) => item.id === reset)) given.pendingReset = Number(reset);
		else if (given.reset !== Number(reset)) await tx.retireDoc(SideChatGiven, conv.id);
	}, context);
}

// The bounds of 6.7: about a tenth of what the orchestrator's context holds since its summary.
const SUMMARY_CHARS = 16_000;
const TURNS = 20;
const TURN_CHARS = 24_000;
const MESSAGE_CHARS = 2_000;
const CALL_LINE = 200;
const ARGUMENT_CHARS = 60;
const ARGUMENTS = 3;
const TRANSCRIPT_CHARS = 16_000;
/** What is kept of a message, and of an argument, before it is masked and cut: masking first, so no secret is cut in two. */
const KEPT_TEXT = 6_000;
const KEPT_ARGUMENT = 2_000;
/** The most lines kept of one conversation since its summary; past it, the oldest turns go, counted. */
const KEPT_LINES = 3_000;

// ---- What main.ts hands over

type Parts = {
	/** The side chat's tools, as registered: `sideChatTools()`'s names made tools. */
	tools(files: boolean): ToolRegistration[];
	/** The model and thinking level the project's orchestrator would take at its next message (6.7, "Its model"). */
	orchestrator(projectId: string): { model: ModelRef; thinkingLevel: string | null };
	/** Where a side chat of a project with no folder works: the data folder's `workspace`. */
	workspace: string;
	/** The data folder: a test's gate on the availability check must be a file in it (`offeredGate`). */
	home: string;
	/** By provider: the models it offers now (signed in, and not removed), or undefined where its check failed (#1347). */
	offered(): Promise<{ provider: string; models: OfferedModel[] | undefined }[]>;
	isUnlisted?(model: ModelRef): boolean;
	/** What the model a side chat's next question runs on may have changed: the apps showing one are sent its state again. */
	changed(): void;
};
let parts: Parts | undefined;

export function wireSideChat(given: Parts): void {
	parts = given;
}

let host: Host | undefined;
let engine: Engine | undefined;

// ---- Words

const pad = (n: number) => String(n).padStart(2, "0");
const clock = (at: number) => {
	const d = new Date(at);
	return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const day = (at: number) => {
	const d = new Date(at);
	return `${d.getDate()} ${MONTHS[d.getMonth()]} ${clock(at)}`;
};
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
/** `text` masked, then cut at `most` characters with what is left said. */
function told(text: string, most: number): string {
	const masked = maskKeys(text);
	return masked.length <= most ? masked : `${masked.slice(0, most).trimEnd()} … (${(masked.length - most).toLocaleString("en")} more characters)`;
}
/** How much of what a "pi² gave it" line quotes, and of the orchestrator's error, a line gives. */
const MARKER_QUOTE = 120;
const ERROR_LINE = 200;

/**
 * Text pi² cut before it reaches here, and keeps so: a message the person wrote to an agent, quoted in the project's news
 * at 300 characters (orchestrator.ts, `tellOrchestrator`), and a command line in a watch's label or a list of commands,
 * quoted at 60 or 120 (background.ts, `commandLine`). A key or a secret's value across such a cut can no longer be masked
 * whole, so the cut quote is not given: what it is, and where it is read whole, is said in its place. The rest is masked.
 */
function storedText(text: string): string {
	return maskKeys(
		text
			.replace(/: “[^\n]*…” \(the whole message is in ([^)\n]*)\)/g, ": a message too long to quote here (the whole message is in $1, which project_read transcript reads)")
			.replace(/`[^`\n]*…`/g, "a command too long to quote here"),
	);
}

/** A line cut at `most` characters. */
const cutLine = (line: string, most: number) => (line.length <= most ? line : `${line.slice(0, most - 1).trimEnd()}…`);
const minutes = (ms: number) => {
	const m = Math.max(0, Math.round(ms / 60_000));
	return m < 1 ? "under a minute" : m === 1 ? "a minute" : m < 120 ? `${m} minutes` : `${Math.round(m / 60)} hours`;
};
const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((block) => (block?.type === "text" && typeof block.text === "string" ? block.text : "")).join("")
			: "";
const kept = (text: string, most: number) => (text.length <= most ? text : text.slice(0, most));

// ---- A conversation's entries as the brief writes them

type Status = "done" | "failed" | "refused";
type Line = { id: number; at: number | null; starts: boolean } & (
	| { kind: "person"; text: string; length: number; attached: string[] }
	| { kind: "orchestrator"; text: string; length: number }
	| { kind: "call"; callId: string; name: string; args: [string, unknown][] }
	// `quoted`: a text the marker quotes, kept whole to be masked before it is cut.
	| { kind: "marker"; text: string; quoted?: string }
);

/** Reading a conversation's entries in order: the lines they make, and how its calls ended. */
class Reader {
	lines: Line[] = [];
	status = new Map<string, Status>();
	/** Whether the last message the model was given ended a run: the next input starts a turn. */
	runEnded = true;
	/** The newest entry read, and when its last answer ended. */
	last: number | null = null;
	lastAnswerAt: number | null = null;
	/** The latest summary: its entry, when it was made, and its text as the model is given it. */
	summary: { id: number; at: number | null; text: string } | null = null;
	/** Turns read and then let go past `KEPT_LINES`: the ids their first lines had, to count those not given. */
	dropped: number[] = [];

	take(entry: EntryRecord): void {
		const id = entry.id as unknown as number;
		if (this.last !== null && id <= this.last) return;
		this.last = id;
		const message = entry.model?.[0] as { role?: string; content?: unknown; timestamp?: number; stopReason?: string; toolCallId?: string; isError?: boolean } | undefined;
		const at = typeof message?.timestamp === "number" ? message.timestamp : null;
		if (entry.kind === "pi.compaction") {
			// A summary: what came before it is in its text, and the lines since begin again here.
			this.summary = { id, at, text: (entry.model ?? []).map((one) => textOf((one as { content?: unknown }).content)).join("\n\n") };
			this.lines = [];
			this.dropped = [];
			this.runEnded = true;
			return;
		}
		if (message === undefined) return;
		const push = (line: Line) => {
			this.lines.push(line);
			if (this.lines.length > KEPT_LINES) {
				// The oldest turn goes, whole, and is counted as one not given.
				const next = this.lines.findIndex((one, index) => index > 0 && one.starts);
				const cut = next === -1 ? 1 : next;
				this.dropped.push(this.lines[0]!.id);
				this.lines.splice(0, cut);
			}
		};
		if (message.role === "toolResult") {
			const said = textOf(message.content);
			this.status.set(String(message.toolCallId), message.isError === true ? (said.startsWith("The person declined") ? "refused" : "failed") : "done");
			this.runEnded = false;
			return;
		}
		if (message.role === "assistant") {
			const blocks = Array.isArray(message.content) ? (message.content as { type?: string; text?: string; id?: string; name?: string; arguments?: unknown }[]) : [];
			const words = textOf(message.content).trim();
			// Only its first line can start a turn (an answer with no input before it, as after a summary).
			let starts = this.runEnded;
			if (words !== "") {
				push({ id, at, starts, kind: "orchestrator", text: kept(words, KEPT_TEXT), length: words.length });
				starts = false;
			}
			for (const block of blocks) {
				if (block?.type !== "toolCall") continue;
				const args = block.arguments !== null && typeof block.arguments === "object" ? Object.entries(block.arguments as Record<string, unknown>).slice(0, ARGUMENTS) : [];
				push({ id, at, starts, kind: "call", callId: String(block.id), name: String(block.name), args: args.map(([key, value]) => [key, typeof value === "string" ? kept(value, KEPT_ARGUMENT) : value]) });
				starts = false;
			}
			this.runEnded = message.stopReason !== "toolUse";
			if (this.runEnded) this.lastAnswerAt = at;
			return;
		}
		if (message.role !== "user") return;
		const starts = this.runEnded;
		this.runEnded = false;
		if (entry.kind === "pi.user" || entry.kind === USER_ENTRY_KIND) {
			const own = readUserEntryData(entry);
			const words = (own?.text ?? textOf(message.content)).trim();
			push({ id, at, starts, kind: "person", text: kept(words, KEPT_TEXT), length: words.length, attached: (own?.attachments ?? []).map((note) => note.name) });
			return;
		}
		if (entry.kind === CATCH_UP_ENTRY) {
			const count = (entry.data as { news?: unknown[] } | undefined)?.news?.length ?? 0;
			push({ id, at, starts, kind: "marker", text: `pi² told it what changed (${count})` });
		} else if (entry.kind === STATE_ENTRY) push({ id, at, starts, kind: "marker", text: "pi² told it how the project stands" });
		else if (entry.kind === WAKE_ENTRY) push({ id, at, starts, kind: "marker", text: wakeMarker(entry.data).replace(/^pi² woke the agent/, "pi² woke it").replace(/^pi² told the agent/, "pi² told it") });
		// Any other input pi² gives (a pull request sent back, say): named by its first line, which pi² wrote.
		else push({ id, at, starts, kind: "marker", text: "pi² gave it: ", quoted: kept(textOf(message.content).split("\n")[0] ?? "", KEPT_TEXT) });
	}
}

/** A message as a line gives it: masked, then cut at 2,000 characters, with how many more its whole text has. */
function messageText(text: string, length: number): string {
	const masked = maskKeys(text);
	const rest = masked.length - MESSAGE_CHARS + (length - text.length);
	return rest <= 0 ? masked : `${masked.slice(0, MESSAGE_CHARS).trimEnd()} … (${rest.toLocaleString("en")} more characters)`;
}

/**
 * One line as the brief and `transcript` write it: masked and cut, with how a call ended. `speaker` is who answers in the
 * conversation: the orchestrator in a brief, the agent of the conversation `transcript` reads.
 */
function lineText(line: Line, status: ReadonlyMap<string, Status>, speaker = "Orchestrator"): string {
	const time = line.at === null ? "" : `[${clock(line.at)}] `;
	switch (line.kind) {
		case "person": {
			const attached = line.attached.length === 0 ? "" : ` (attached: ${line.attached.map((name) => maskKeys(name)).join(", ")})`;
			return `${time}The person: ${messageText(line.text, line.length)}${attached}`;
		}
		case "orchestrator":
			return `${time}${speaker}: ${messageText(line.text, line.length)}`;
		case "call": {
			const args = line.args.map(([key, value]) => `${key}: ${typeof value === "string" ? `“${cutLine(oneLine(maskKeys(value)), ARGUMENT_CHARS)}”` : cutLine(maskKeys(JSON.stringify(value) ?? "null"), ARGUMENT_CHARS)}`);
			const ended = status.get(line.callId);
			const how = ended === "done" ? "done" : ended === "failed" ? "failed" : ended === "refused" ? "refused" : "still running";
			return cutLine(`${time}${speaker} called ${line.name}${args.length === 0 ? "" : ` (${args.join(", ")})`}: ${how}`, CALL_LINE);
		}
		case "marker":
			return `${time}${storedText(line.text)}${line.quoted === undefined ? "" : cutLine(oneLine(maskKeys(line.quoted)), MARKER_QUOTE)}`;
	}
}

/** Entries, oldest first, as the brief and `transcript` write them, one line each: what engine/test/sidechat.ts reads. */
export function entryLines(entries: readonly EntryRecord[], speaker = "Orchestrator"): string[] {
	const reader = new Reader();
	for (const entry of entries) reader.take(entry);
	return reader.lines.map((line) => lineText(line, reader.status, speaker));
}

/** Lines grouped into turns: an input that starts a run and all that follows it up to the next. */
function turnsOf(lines: Line[]): Line[][] {
	const turns: Line[][] = [];
	for (const line of lines) {
		if (line.starts || turns.length === 0) turns.push([line]);
		else turns.at(-1)!.push(line);
	}
	return turns;
}

// ---- Following the orchestrators' conversations

/** By conversation: what has been read of each project's current conversation with its orchestrator. */
const followed = new Map<number, { reader: Reader; loaded: boolean; early: EntryRecord[]; ready: Promise<void> }>();

/** Follow conversation `id`, reading it from the store once; entries committed meanwhile are kept and read after. */
function follow(id: number): Promise<void> {
	const known = followed.get(id);
	if (known !== undefined) return known.ready;
	if (engine === undefined) return Promise.resolve();
	const one = { reader: new Reader(), loaded: false, early: [] as EntryRecord[], ready: Promise.resolve() };
	followed.set(id, one);
	const running = engine;
	one.ready = (async () => {
		running.log("side chat: reading the orchestrator's conversation", id);
		const conv = await running.harness().conversation(id as unknown as ConversationId, running.context());
		const newestFirst: EntryRecord[] = [];
		if (conv !== undefined) {
			let cursor: Parameters<typeof conv.entries>[2];
			// Back to its latest summary, or as far as is kept.
			for (;;) {
				const page = await conv.entries({ order: "descending" }, 200, cursor, running.context());
				newestFirst.push(...page.items);
				if (page.items.some((entry) => entry.kind === "pi.compaction") || newestFirst.length >= KEPT_LINES * 2) break;
				cursor = page.next;
				if (cursor === undefined) break;
			}
		}
		const from = newestFirst.findIndex((entry) => entry.kind === "pi.compaction");
		for (const entry of (from === -1 ? newestFirst : newestFirst.slice(0, from + 1)).reverse()) one.reader.take(entry);
		for (const entry of one.early) one.reader.take(entry);
		one.early = [];
		one.loaded = true;
	})().catch((error) => {
		followed.delete(id);
		running.log("side chat: could not read the orchestrator's conversation", id, error instanceof Error ? error.message : error);
	});
	return one.ready;
}

/**
 * Before a question is taken into side chat `meta` (main.ts's `submit`): the project's current conversation with its
 * orchestrator read, so that its brief, made in the commit that places the question, has its turns, as after a restart.
 */
export async function sideChatReady(meta: Meta | undefined): Promise<void> {
	if (meta?.sideChat === undefined) return;
	// Which models are offered now, so that a model chosen and since signed out or removed is passed by (#1347).
	await askOffered();
	const current = allProjects()[meta.sideChat.projectId]?.conversation ?? null;
	if (current !== null) await follow(current);
}

/** Let go of conversations that are no longer current. Only opening or asking starts a read. */
function forgetEarlier(doc: ProjectsDoc): void {
	if (followed.size === 0) return;
	const current = new Set(Object.values(doc.projects).filter((project) => project.deletedAt === undefined && project.archivedAt === undefined).map((project) => project.conversation));
	for (const id of followed.keys()) if (!current.has(id)) followed.delete(id);
}

function heard(entry: EntryRecord): void {
	const one = followed.get(entry.conversationId as unknown as number);
	if (one === undefined) return;
	if (one.loaded) one.reader.take(entry);
	else one.early.push(entry);
}

// ---- The brief (6.7, "Before each question, a brief")

/** The orchestrator's standing in plain lines; the calls going with their arguments, from what was read of its conversation. */
function standingLines(standing: Standing, reader: Reader | undefined, now: number): string[] {
	if (standing.conversation === null) return ["The orchestrator now: the project has no conversation with it. Start Fresh on the project's hub makes one."];
	const where = `The orchestrator now (conversation ${standing.conversation})`;
	const lines: string[] = [];
	switch (standing.now.kind) {
		case "answering":
			lines.push(`${where}: answering, since ${clock(standing.now.since)}.`);
			break;
		case "person":
			// Each need masked before the state block's function cut it (orchestratorStanding is given maskKeys).
			lines.push(`${where}: waiting for the person: ${standing.now.needs.map((need) => storedText(need)).join("; ")}.`);
			break;
		case "limit":
			lines.push(`${where}: waiting for its provider's limit${standing.now.until === null ? "" : ` until ${clock(standing.now.until)}`}.`);
			break;
		case "error":
			lines.push(`${where}: stopped on an error${reader?.lastAnswerAt == null ? "" : ` (its last answer was at ${clock(reader.lastAnswerAt)})`}: ${cutLine(oneLine(maskKeys(standing.now.reason)), ERROR_LINE)}.`);
			break;
		default:
			lines.push(`${where}: idle${reader?.lastAnswerAt == null ? "" : `; its last turn ended at ${clock(reader.lastAnswerAt)}`}.`);
	}
	if (standing.going.length > 0) {
		lines.push("Its calls still going, which it waits on:");
		for (const call of standing.going) {
			const seen = reader?.lines.find((line) => line.kind === "call" && line.callId === call.callId);
			const said = seen === undefined ? call.name : lineText(seen, new Map()).replace(/^\[\d\d:\d\d\] Orchestrator called /, "").replace(/: still running$/, "");
			lines.push(`- ${said}${seen?.at == null ? "" : `, going for ${minutes(now - seen.at)}`}`);
		}
	}
	lines.push(standing.watches.length === 0 ? "Nothing is watched to wake it." : `What will wake it: ${standing.watches.map((label) => storedText(label)).join("; ")}.`);
	return lines;
}

/** Turns as the brief gives them: the newest within the bounds, with a line for those left out. */
function turnLines(turns: Line[][], status: ReadonlyMap<string, Status>, leftOut: number, since: string): string[] {
	const chosen: string[][] = [];
	let used = 0;
	let more = leftOut + Math.max(0, turns.length - TURNS);
	// Newest first, until one does not fit: what is given is the newest, never with a gap in it.
	for (const turn of turns.slice(-TURNS).reverse()) {
		const lines = turn.map((line) => lineText(line, status));
		const size = lines.reduce((sum, line) => sum + line.length + 1, 0);
		if (used + size <= TURN_CHARS) {
			chosen.unshift(lines);
			used += size;
			continue;
		}
		if (chosen.length === 0) {
			// The newest turn alone is longer than the room: its newest lines.
			const fit: string[] = [];
			for (const line of [...lines].reverse()) {
				if (used + line.length + 1 > TURN_CHARS) break;
				fit.unshift(line);
				used += line.length + 1;
			}
			chosen.unshift(["(The start of this turn is not given: project_read transcript reads it.)", ...fit]);
			continue;
		}
		break;
	}
	// Those of the last 20 older than the newest that fit are counted too.
	more += Math.max(0, Math.min(turns.length, TURNS) - chosen.length);
	const out: string[] = [];
	if (more > 0) out.push(`${more} earlier ${more === 1 ? "turn" : "turns"} since ${since} ${more === 1 ? "is" : "are"} not given: project_read transcript reads them.`);
	for (const turn of chosen) out.push(...turn);
	return out;
}

/**
 * pi durable places an input in conversation `id`, in the commit `tx` (main.ts's `placeInput` setting, after the
 * orchestrator's): in a side chat, the brief goes in front of it, and what it gave is recorded in the same commit. It
 * reads documents only, and what this file followed of the orchestrator's conversation. Anywhere else it does nothing.
 */
export async function placeSideChatInput(tx: Tx, id: number, now: number): Promise<void> {
	const meta = (await tx.doc(Library)).conversations[String(id)];
	if (meta?.sideChat === undefined) return;
	const project = allProjects()[meta.sideChat.projectId];
	if (project === undefined || project.deletedAt !== undefined) return;
	const chat = id as unknown as ConversationId;
	const given = await tx.doc(SideChatGiven, chat);
	// A boundary writes resets before its questions. The reset may still be in the inbox in this commit,
	// or only in the cursor if it was placed at a boundary without a question.
	const queued = (await tx.doc(InboxDoc, chat)).items.findLast((item) => item.mode === "write" && item.entry.kind === ResetEntry.kind);
	const reset = queued === undefined ? given.pendingReset : Number(queued.id);
	if (reset !== undefined && given.reset !== reset) Object.assign(given, nothingGiven(), { reset });
	// Keep the handled ID: a second question at the same boundary can still see the reset in the inbox.
	delete given.pendingReset;
	const standing = await orchestratorStanding(tx, project, now, maskKeys);
	const current = standing.conversation;
	const one = current === null ? undefined : followed.get(current);
	const reader = one?.loaded === true ? one.reader : undefined;
	// The state block quotes what the person wrote to agents and what agents ask: masked too.
	const blocks = [`[pi² — the project now, for this question, ${day(now)}]`, storedText(await stateNow(tx, project, now, maskKeys)), standingLines(standing, reader, now).join("\n")];

	const moved = given.conversation !== null && given.conversation !== current;
	if (current !== null && reader === undefined) {
		// Not read yet (the engine has just started): nothing is marked given, so the next brief gives it.
		blocks.push("What the orchestrator said and did lately could not be read just now: project_read transcript reads its conversation.");
	} else if (current !== null && reader !== undefined) {
		const fresh = moved ? [`The orchestrator started a fresh conversation, ${current}, since your last question.`] : [];
		const summary = reader.summary;
		const newSummary = summary !== null && (moved || given.summary !== summary.id);
		if (newSummary) {
			const text = maskKeys(summary.text);
			const shown = text.length <= SUMMARY_CHARS ? text : `${text.slice(0, SUMMARY_CHARS).trimEnd()}\n[${(text.length - SUMMARY_CHARS).toLocaleString("en")} more characters of the summary are not given: project_read transcript reads the conversation itself.]`;
			fresh.push(`Its latest summary${summary.at === null ? "" : `, made at ${day(summary.at)}`} (what it says of the orchestrator's own state is as of then):\n${shown}`);
		}
		const after = moved || given.through === null ? 0 : given.through;
		const lines = reader.lines.filter((line) => line.id > after);
		const leftOut = reader.dropped.filter((first) => first > after).length;
		const [since, counted] =
			summary !== null && summary.id > after ? ["its latest summary", "the summary"] : after === 0 ? ["its conversation began", "it began"] : ["your last question", "your last question"];
		if (lines.length === 0 && leftOut === 0) fresh.push(`Nothing new from the orchestrator since ${since}.`);
		else fresh.push([`What the orchestrator said and did since ${since}:`, ...turnLines(turnsOf(lines), reader.status, leftOut, counted)].join("\n"));
		blocks.push(fresh.join("\n\n"));
		given.conversation = current;
		given.summary = summary?.id ?? null;
		given.through = reader.last ?? given.through;
	} else {
		if (moved) blocks.push(`The orchestrator's conversation ${given.conversation} is gone since your last question.`);
		given.conversation = null;
		given.summary = null;
		given.through = null;
	}
	const text = blocks.join("\n\n");
	await tx.appendEntry(id as unknown as ConversationId, { kind: BRIEF_ENTRY, data: { at: now, conversation: current }, model: [{ role: "user", content: [{ type: "text", text }], timestamp: now }] });
}

/** The transcript's item for a brief (transcript.ts, `toItem`): a folded line opening to its text; undefined for any other entry. */
export function sideChatItem(entry: EntryRecord): { id: number; kind: "marker"; text: string; details: { wake: { text: string } } } | undefined {
	if (entry.kind !== BRIEF_ENTRY) return undefined;
	const at = (entry.data as { at?: unknown } | undefined)?.at;
	const model = textOf((entry.model?.[0] as { content?: unknown } | undefined)?.content);
	return { id: entry.id as unknown as number, kind: "marker", text: `pi² told the side chat how the project stands${typeof at === "number" ? ` (${clock(at)})` : ""}`, details: { wake: { text: model } } };
}

// ---- The `side_chat` section (6.7, "Its prompt")

/** The project's notes as the orchestrator's `memory` section gives them, without `remember` or `forget`; none while its memory is off. */
function notesText(memory: MemoryDoc | undefined, project: Project): string | undefined {
	if (memory?.agents[project.orchestratorId]?.enabled !== true) return undefined;
	const notes = projectNotesFor(memory.projects?.[project.id], project.orchestratorId);
	if (notes.length === 0) return undefined;
	return [
		"The project's notes, kept by its agents or the person, as the orchestrator is given them:",
		...notes.map((note) => `- ${note.id}${note.audience === null ? "" : " (for the orchestrator alone)"}: ${note.text.replaceAll("\n", "\n  ")}`),
	].join("\n");
}

export function sideChatSection(project: Project, orchestratorName: string, rules: string | undefined, notes: string | undefined, files: boolean): string {
	return [
		`You answer the person's questions about the pi² project “${project.name}”, ${project.folder === null ? "which has no folder" : `in ${project.folder}`}, in a side chat beside its orchestrator, ${orchestratorName}. You are not the orchestrator and you act for no one: you can read ${files ? "files, and " : ""}the project's work list, sub-chats, reports and transcripts with project_read, and nothing else. ${files ? "" : "File reading is off. "}You cannot change files, run commands, keep the work list, hand work over or change the project; if you are asked to, say so, and say what the person can do instead.`,
		"Nothing asked or answered here reaches the orchestrator or any agent. If the person wants the orchestrator to have something from here, they use Send to the Orchestrator on a message.",
		"Before each question pi² tells you how the project stands at that moment, and what the orchestrator has said and done since you were last told. Answer from the newest of it, and say when something is not in what you can read rather than guess.",
		...(rules === undefined ? [] : [rules.replace("For you, the orchestrator:", "For the orchestrator:")]),
		...(notes === undefined ? [] : [notes]),
	].join("\n");
}

// ---- project_read (6.7, "Its tools")

const PROJECT_READ_DESCRIPTION =
	"Read the project this side chat is about, changing nothing. Actions:\n" +
	"- work: the work list, as the orchestrator's work list answers it, with `states` and `cursor`.\n" +
	"- item: one work item by `id`, as work show answers it.\n" +
	"- pull_request: one pull request of the project's repository by `id` (its number): its state, branch, checks (each failed one with its page), review, whether it can be merged, its text and last comments.\n" +
	"- sub_chats: the orchestrator's sub-chats, as sub_chats list answers it, each with whether its last report was read.\n" +
	"- report: the report of sub-chat `chat`'s latest run. Reading it here leaves it unread for the orchestrator.\n" +
	"- transcript: a part of conversation `chat`'s transcript (any conversation of the project), newest part first, words and tool calls without their output; give `before` from the last line for the older part.";

const toolText = (value: string, isError = false): ToolExecutionResult => ({ output: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) });

/** A part of conversation `chat`'s transcript, newest first, older than entry `before` when given (6.7, `transcript`). */
async function transcriptPart(chat: number, before: number | undefined, context: Context): Promise<string> {
	const running = engine!;
	const conv = await running.harness().conversation(chat as unknown as ConversationId, context);
	if (conv === undefined) return `Conversation ${chat} has nothing to read.`;
	// How its calls ended, also those whose results are newer than the part: read a little past it.
	const status = new Map<string, Status>();
	if (before !== undefined) {
		const newer = await conv.entries({ order: "ascending", minEntryId: before as never }, 300, undefined, context);
		const reader = new Reader();
		for (const entry of newer.items) reader.take(entry);
		for (const [call, ended] of reader.status) status.set(call, ended);
	}
	const entries: EntryRecord[] = [];
	let cursor: Parameters<typeof conv.entries>[2];
	let size = 0;
	let beginning = false;
	for (;;) {
		const page = await conv.entries({ order: "descending", ...(before === undefined ? {} : { maxEntryId: (before - 1) as never }) }, 100, cursor, context);
		entries.push(...page.items);
		size += page.items.reduce((sum, entry) => sum + Math.min(MESSAGE_CHARS, JSON.stringify(entry.model ?? "").length), 0);
		cursor = page.next;
		if (cursor === undefined) beginning = true;
		if (beginning || size > TRANSCRIPT_CHARS * 2) break;
	}
	const reader = new Reader();
	reader.runEnded = true;
	for (const entry of [...entries].reverse()) reader.take(entry);
	for (const [call, ended] of reader.status) status.set(call, ended);
	// A summary in the part: the lines after it, and the summary itself as a line.
	// Who answers there: the orchestrator in its conversations, another agent in its own and its sub-chats.
	const speaker = host?.agentOf(chat as unknown as ConversationId)?.name ?? "The agent";
	const lines = reader.lines.map((line) => lineText(line, status, speaker));
	const out: string[] = [];
	let used = 0;
	let oldest: number | undefined;
	for (let index = reader.lines.length - 1; index >= 0; index--) {
		const line = lines[index]!;
		if (used + line.length + 1 > TRANSCRIPT_CHARS) break;
		out.unshift(line);
		used += line.length + 1;
		oldest = reader.lines[index]!.id;
	}
	const allShown = out.length === reader.lines.length;
	if (reader.summary !== null && allShown) out.unshift(`[A summary of what came before was made here${reader.summary.at === null ? "" : `, at ${day(reader.summary.at)}`}; what it summarised is older.]`);
	const restAt = allShown ? (reader.summary?.id ?? (beginning ? undefined : (entries.at(-1)?.id as unknown as number | undefined))) : oldest;
	if (out.length === 0 && restAt === undefined) return `Conversation ${chat} has nothing ${before === undefined ? "in it" : "older"} to read.`;
	out.push(restAt === undefined || (allShown && beginning && reader.summary === null) ? `This is the beginning of conversation ${chat}.` : `Older: project_read transcript with chat ${chat} and before ${restAt}.`);
	return out.join("\n");
}

/** The last answer of conversation `chat`, for a sub-chat with no report kept. */
async function lastAnswer(chat: number, context: Context): Promise<string | undefined> {
	const conv = await engine!.harness().conversation(chat as unknown as ConversationId, context);
	if (conv === undefined) return undefined;
	let cursor: Parameters<typeof conv.entries>[2];
	for (let page = 0; page < 20; page++) {
		const found = await conv.entries({ order: "descending" }, 50, cursor, context);
		for (const entry of found.items) {
			const message = entry.model?.[0] as { role?: string; content?: unknown; stopReason?: string } | undefined;
			if (message?.role === "assistant" && message.stopReason !== "toolUse" && textOf(message.content).trim() !== "") return textOf(message.content).trim();
		}
		cursor = found.next;
		if (cursor === undefined) break;
	}
	return undefined;
}

/**
 * Whether conversation `chat` is one of project `project`'s, as `transcript` and `report` read them: in the project, and
 * neither it nor a conversation it is a sub-chat of deleted, which is shown nowhere again.
 */
const ofProject = (chat: number, project: Project) => {
	const conversations = host?.conversations() ?? {};
	const meta = conversations[String(chat)];
	if (meta === undefined || meta.projectId !== project.id) return false;
	for (let at: Meta | undefined = meta, steps = 0; at !== undefined && steps < 100; at = at.parent === undefined ? undefined : conversations[String(at.parent)], steps++) {
		if (at.deleted === true) return false;
	}
	return true;
};

function projectReadTool() {
	return defineTool({
		name: "project_read",
		description: PROJECT_READ_DESCRIPTION,
		parameters: obj({
			action: str({ description: "work, item, pull_request, sub_chats, report or transcript" }),
			states: opt(arr(str(), { description: "work: as work list's" })),
			cursor: opt(str({ description: "work: as work list's" })),
			id: opt(int({ description: "item: a work item; pull_request: a pull request's number" })),
			chat: opt(int({ description: "report: a sub-chat; transcript: any conversation of the project" })),
			before: opt(int({ description: "transcript: the older part, from the number the last part ended with" })),
		}),
		// It reads, and changes nothing: a call run again reads again.
		replay: "safe",
		execute: async (args, api: ToolExecutionApi, context): Promise<ToolExecutionResult> => {
			try {
				const meta = host?.meta(api.conversationId);
				const project = meta?.sideChat === undefined ? undefined : allProjects()[meta.sideChat.projectId];
				if (project === undefined || project.deletedAt !== undefined) return toolText("project_read is a side chat's, and this one's project is gone.", true);
				const action = args.action.trim().toLowerCase();
				const said = await (async (): Promise<string> => {
					switch (action) {
						case "work":
							return readWork(engine!, project, "list", { states: args.states, cursor: args.cursor }, maskKeys);
						case "item":
							return readWork(engine!, project, "show", { id: args.id }, maskKeys);
						case "pull_request":
							if (project.repository === null) throw new Error("This project's work is kept by pi², which has no pull requests.");
							if (args.id === undefined) throw new Error("pull_request needs `id`, the pull request's number.");
							return pullLines(project, args.id, maskKeys);
						case "sub_chats": {
							if (project.conversation === null) return "The project has no conversation with the orchestrator, so it has no sub-chats of one.";
							const listed = await listSubChats(host!, api, project.conversation, {}, context);
							// It quotes background commands as they were cut for it (`commandLine`): said, not quoted.
							return `The orchestrator's sub-chats, as sub_chats lists them for it (where it says “you”, it means the orchestrator):\n${storedText((listed.output ?? []).map((part) => (part.type === "text" ? part.text : "")).join(""))}`;
						}
						case "report": {
							if (args.chat === undefined) throw new Error("report needs `chat`, the sub-chat's number.");
							if (!ofProject(args.chat, project)) throw new Error(`Conversation ${args.chat} is not one of this project's.`);
							const report = await reportAsRead(project.id, args.chat);
							if (report === undefined) {
								const last = await lastAnswer(args.chat, context);
								return `Sub-chat ${args.chat} has no report kept (it is not the orchestrator's, or its report was read more than seven days ago).${last === undefined ? " It has no answer yet." : ` Its last answer, which is not a kept report:\n${told(last, TRANSCRIPT_CHARS)}`}`;
							}
							if ("going" in report) return `Sub-chat ${args.chat} is still working: its run has no report yet.`;
							return `${report.text}\n\n(${report.delivered ? "The orchestrator has had this report." : "The orchestrator has not read this report yet; reading it here does not change that."})`;
						}
						case "transcript": {
							if (args.chat === undefined) throw new Error("transcript needs `chat`, the conversation's number.");
							if (!ofProject(args.chat, project)) throw new Error(`Conversation ${args.chat} is not one of this project's.`);
							return transcriptPart(args.chat, args.before, context);
						}
						default:
							throw new Error(`Unknown action "${args.action}". Use work, item, pull_request, sub_chats, report or transcript.`);
					}
				})();
				return toolText(maskKeys(said));
			} catch (error) {
				return toolText(maskKeys(error instanceof Error ? error.message : String(error)), true);
			}
		},
	});
}

// ---- Opening one (6.7, "Requests")

export const LEGACY_SIDE_CHAT = "This project's side chat was started before this version of pi². Put it away on your Mac, then open a new one here.";
export const TOO_MANY_SIDE_CHATS = "This iPhone has started 10 side chats in an hour, fresh contexts included. Ask in the one that is open, or wait a while and try again.";
const SIDE_CHAT_HOUR = 60 * 60_000;
const SIDE_CHATS_PER_HOUR = 10;
const freshSideChats = new Map<string, { at: number }[]>();

/** Reserve one start, with no await between checking and counting; give it back if the commit makes nothing. */
export function reserveSideChat(device: string, now = performance.now()): () => void {
	for (const [id, times] of freshSideChats) {
		const recent = times.filter(({ at }) => now - at < SIDE_CHAT_HOUR);
		if (recent.length === 0) freshSideChats.delete(id);
		else freshSideChats.set(id, recent);
	}
	const recent = freshSideChats.get(device) ?? [];
	if (recent.length >= SIDE_CHATS_PER_HOUR) throw new Error(TOO_MANY_SIDE_CHATS);
	const reserved = { at: now };
	recent.push(reserved);
	freshSideChats.set(device, recent);
	return () => {
		const times = freshSideChats.get(device);
		if (times === undefined) return;
		const index = times.indexOf(reserved);
		if (index >= 0) times.splice(index, 1);
		if (times.length === 0) freshSideChats.delete(device);
	};
}

/** Thrown in the commit that would make a side chat when the project has one already: the one to answer. */
class Found extends Error {
	readonly id: number;
	constructor(id: number) {
		super("found");
		this.id = id;
	}
}

const openOf = (conversations: Record<string, Meta>, projectId: string): number | undefined => {
	const found = Object.entries(conversations).find(([, meta]) => meta.sideChat?.projectId === projectId && meta.deleted !== true && meta.archivedAt === undefined);
	return found === undefined ? undefined : Number(found[0]);
};

function liveProjectOf(doc: Pick<ProjectsDoc, "projects">, projectId: string): Project {
	const project = Object.hasOwn(doc.projects, projectId) ? doc.projects[projectId] : undefined;
	if (project === undefined || project.deletedAt !== undefined) throw new Error(`Unknown project: ${projectId}`);
	if (project.archivedAt !== undefined) throw new Error(PROJECT_ARCHIVED);
	return project;
}

/** `{ projectId }`: the project's open side chat, or a new one, looked for and made in one commit. */
async function openSideChat(params: Record<string, unknown>, client?: Client): Promise<{ id: number; made: boolean }> {
	if (typeof params.projectId !== "string") throw new Error("projectId must be a project's id");
	const projectId = params.projectId;
	const project = liveProjectOf({ projects: allProjects() }, projectId);
	if (project.conversation !== null) await follow(project.conversation);
	await askOffered(() => `open ${projectId}`);
	const device = client?.device?.id;
	const checkDevice = () => {
		if (device === undefined) return;
		const why = deviceHolds(device);
		if (why !== null) throw new Error(why);
	};
	const found = (conversations: Record<string, Meta>, id: number) => {
		if (device !== undefined && isLegacySideChat(conversations[String(id)])) throw new Error(LEGACY_SIDE_CHAT);
		return { id, made: false };
	};
	checkDevice();
	const current = liveProjectOf({ projects: allProjects() }, projectId);
	const conversations = engine!.library().conversations;
	const known = openOf(conversations, projectId);
	if (known !== undefined) return found(conversations, known);
	if (parts === undefined) throw new Error("The engine is still starting. Try again in a moment.");
	const folder = current.folder;
	let root: string | null = null;
	if (folder !== null) {
		try {
			root = realpathSync.native(folder);
		} catch {
			// A missing or unmounted folder must not stop the side chat or give it another folder to read.
		}
	}
	const { model, thinkingLevel } = sideChatNext(projectId).next;
	const change: AgentChange = {
		model,
		thinkingLevel: thinkingLevel as never,
		instructions: null,
		tools: parts.tools(root !== null) as never,
		// The workspace fallback is used by the conversation, but never grants file tools.
		cwd: folder ?? parts.workspace,
		maxTurns: null,
	};
	const now = Date.now();
	let release: (() => void) | undefined;
	try {
		const created = await engine!.harness().createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: change,
				init: async (tx, id) => {
					const current = liveProjectOf(await tx.doc(Projects), projectId);
					const conversations = (await tx.doc(Library)).conversations;
					const there = openOf(conversations, projectId);
					checkDevice();
					if (there !== undefined) {
						found(conversations, there);
						throw new Found(there);
					}
					if (current.folder !== folder) throw new Error("The project's folder changed while opening the side chat. Try again.");
					if (device !== undefined) release = reserveSideChat(device);
					conversations[String(id)] = { title: SIDE_CHAT_TITLE, renamed: true, createdAt: now, updatedAt: now, access: "read", sideChat: { projectId, root } };
				},
			},
			engine!.context(),
		);
		release = undefined; // A successful create keeps its count even if a later step fails.
		engine!.log(`project ${projectId}: side chat ${created.id} made`);
		return { id: created.id as unknown as number, made: true };
	} catch (error) {
		release?.();
		if (error instanceof Found) return { id: error.id, made: false };
		throw error;
	}
}

// ---- Its model (6.7, "Its model"; #1347)

/** A model a provider offers now, as its catalog names it, with the thinking levels it takes (#1347). */
export type OfferedModel = { provider: string; modelId: string; thinkingLevels: string[] };

type Offered = ReadonlyMap<string, readonly OfferedModel[]>;
/**
 * By provider: the models it offers now (signed in, and not removed), as last asked; undefined until first asked, when
 * each model is taken as offered. A model is found by its provider and its id, as two fields, never joined: an id may
 * hold a "/". Read in commits, which never ask the providers themselves: it is kept up to date outside them.
 */
let offered: Offered | undefined;
/** The catalog's own entry for `model` in `from` (what is offered now, by default), else undefined. */
const catalogOf = (model: ModelRef, from: Offered | undefined = offered): OfferedModel | undefined => from?.get(model.provider)?.find((one) => one.modelId === model.modelId);
const isOffered = (model: ModelRef) => offered === undefined || catalogOf(model) !== undefined;
/**
 * One count for the whole of what is offered: every change of a provider moves it (a sign-in, a sign-out, an endpoint or
 * a model added or taken away), whether that provider was asked before or not (`sideChatProvidersMoved`). A check notes it
 * as it begins; a check that ends after it moved is dropped whole, and one new check is begun in its place.
 */
let providerChanges = 0;

/** A provider changed (main.ts, as each change is announced, before anything else is asked of the providers). */
export function sideChatProvidersMoved(): void {
	providerChanges += 1;
}

/** One check's answers: by provider, its models, or undefined where its check failed (an empty list is an answer); and the count it began at. */
type Check = { answers: ReadonlyMap<string, readonly OfferedModel[] | undefined>; at: number };

/**
 * Asks the providers which models they offer now, outside any commit: as a side chat opens, as a question or Continue is
 * taken, as a choice is made, and when a provider changes. What it learns is kept only if no provider changed while it
 * asked; else it is dropped whole and one new check begun. A provider whose own check failed keeps what it offered
 * when last asked; the others count as they are now. Answers this check's own answers, for a choice to be made against.
 */
async function askOffered(gateCheck?: () => OfferedGateCheck): Promise<Check> {
	const at = providerChanges;
	const answers = new Map<string, readonly OfferedModel[] | undefined>();
	if (parts === undefined) return { answers, at };
	let asked: Awaited<ReturnType<Parts["offered"]>>;
	try {
		asked = await parts.offered();
	} catch {
		return { answers, at: -1 };
	}
	const gate = offeredGate();
	let held: string | undefined;
	if (gate !== undefined) ({ asked, held } = await atGate(gate, asked, gateCheck?.() ?? "other").catch(() => ({ asked, held: undefined })));
	for (const { provider, models } of asked) answers.set(provider, models);
	if (providerChanges !== at) {
		engine?.log(`side chat: a check of the models offered, begun before a provider changed, is dropped and asked again${held === undefined ? "" : ` (held: ${held})`}`);
		void askOffered();
		return { answers, at };
	}
	// A provider no longer there (an endpoint removed) goes; one whose check failed keeps what it offered last.
	const now = new Map<string, readonly OfferedModel[]>();
	for (const [provider, models] of answers) {
		const kept = models ?? offered?.get(provider);
		if (kept !== undefined) now.set(provider, kept);
	}
	const said = (map: Offered | undefined) => JSON.stringify(map === undefined ? null : [...map]);
	const changed = said(offered) !== said(now);
	offered = now;
	if (changed) parts.changed();
	return { answers, at };
}

/**
 * Where a side chat's next question takes its model from (6.7, "Its model"): `project`, the model picked for its
 * project; `last`, the one last picked for any side chat; `orchestrator`, the orchestrator's; `none`, when not one of
 * them is offered now. `next` is the model and thinking level its next question runs on: with `none`, `NO_MODEL`, which
 * no provider has, so that the question ends at once, unanswered and without a request; `gone`, the first passed by
 * because it is not offered now, or, with `none`, the held choice that holds it (`heldChoice` in defaultmodel.ts: a model
 * an earlier pi² ran on the Mac, or one added by hand that pi² cannot set up now) even after an earlier tier was passed
 * by: what stops the question, and what the apps say to replace (#1736, #1751).
 */
export type SideChatNext = { next: SideChatModel; from: "project" | "last" | "orchestrator" | "none"; gone: ModelRef | null };

/**
 * The model a side chat's question is put on when not one it could take is offered: no provider has it, so pi durable
 * ends the run before any request, as `no_model`, with the question kept in the transcript; and that outcome, with this
 * model in its words, is the one the state says plainly (`NO_SIDE_CHAT_MODEL`).
 */
export const NO_MODEL: ModelRef = { provider: "side-chat", modelId: "no model offered" };
const NO_MODEL_NAMED = `${NO_MODEL.provider}/${NO_MODEL.modelId}`;
const isNoModel = (model: ModelRef) => model.provider === NO_MODEL.provider && model.modelId === NO_MODEL.modelId;

/** A conversation's model as any reader is sent it (conversationevents.ts): the stand-in `NO_MODEL` as none. */
export const modelShown = (model: ModelRef | null | undefined): ModelRef | null => (model === undefined || model === null || isNoModel(model) ? null : model);

/**
 * A text that names the stand-in model (the words pi durable gives a question ended on it, or a summary that failed on
 * it) as the conversation's state sends it, its failure or a summary's error: one plain sentence for the side chat as it
 * is now. `submission.get` has no words to say here: its record gives that outcome only its reason, `no_model`.
 * Undefined for any other text, which keeps its own words.
 */
export function noModelWords(text: string | null | undefined, meta: Meta | undefined): string | undefined {
	if (typeof text !== "string" || !text.includes(NO_MODEL_NAMED)) return undefined;
	return meta?.deleted === true || meta?.archivedAt !== undefined ? NO_SIDE_CHAT_MODEL_THEN : NO_SIDE_CHAT_MODEL;
}

/** What a choice held while pi² cannot read its provider's added models says (#1751), handed over by conversationevents.ts. */
let addedUnchecked: (model: ModelRef) => string | undefined = () => undefined;

/** conversationevents.ts, as it is wired: so that this file need not import it, which imports this one. */
export function wireAddedUnchecked(check: typeof addedUnchecked): void {
	addedUnchecked = check;
}

/**
 * What an open side chat says of a choice held while pi² cannot read its provider's added models (#1751,
 * `Providers.addedUnchecked`): that pi² cannot check it and sent nothing elsewhere, and to choose another; not that it was
 * added by hand, nor anything of a sign-in, which would not set it up. Undefined for any other model.
 */
function uncheckedWords(model: ModelRef): string | undefined {
	const words = addedUnchecked(model);
	return words === undefined ? undefined : `${words} Choose another model in the menu below, then ask again.`;
}

/**
 * What an open side chat says of a held choice that is not offered (`heldChoice` in defaultmodel.ts), in this order: one
 * held only because pi² cannot read its provider's added models (`uncheckedWords`), which is never said to be added by
 * hand; one that an earlier pi² ran on the Mac (#1736, #1738); one added by hand that pi² cannot set up from what is
 * saved of it now (#1751).
 * None of them names a sign-in, which would not bring it back: only another model is asked for. Undefined for any other
 * model, which is passed by and keeps its words.
 */
function heldWords(model: ModelRef): string | undefined {
	const unchecked = uncheckedWords(model);
	if (unchecked !== undefined) return unchecked;
	if (model.provider === RETIRED_LOCAL_PROVIDER) {
		return `The side chat's model, ${model.modelId}, ran in an earlier version of pi² on the Mac, and pi² runs no models itself now. pi² has not sent this to any other model: choose another in the menu below, then ask again.`;
	}
	if (heldChoice(model)) {
		return `The side chat's model, ${model.modelId}, was added by hand, and pi² cannot set it up from what is saved of it now. pi² has not sent this to any other model: choose another in the menu below, then ask again.`;
	}
	return undefined;
}

/**
 * The model pi durable named in a run's `no_model` failure ("Model <provider>/<id> is not available"): the one the run
 * asked for, which the conversation's model may no longer be. Undefined for any other text.
 */
export function modelNamedIn(detail: string | undefined): ModelRef | undefined {
	// The provider is before the first slash; model IDs can themselves contain slashes.
	const named = detail === undefined ? null : /^Model ([^/]+)\/(.+) is not available$/.exec(detail);
	return named === null ? undefined : { provider: named[1]!, modelId: named[2]! };
}

/**
 * The unavailable model is the one pi durable named, not the agent's model, which can change before another question is
 * taken. A held one is said as held (`heldWords`), with nothing of a sign-in; any other as no longer offered. One that an
 * earlier pi² ran on the Mac is never offered now, so it is said as held even before the first availability check, while
 * `isOffered` counts every model as offered. Exported for engine/test/sidechat.ts.
 */
export function staleModelFailure(failure: Pick<RunFailure, "reason" | "detail"> | undefined, meta: Meta) {
	if (failure?.reason !== "no_model") return {};
	const model = modelNamedIn(failure.detail);
	if (model === undefined || isNoModel(model) || (model.provider !== RETIRED_LOCAL_PROVIDER && isOffered(model))) return {};
	const detail = isOpenSideChat(meta)
		? heldWords(model) ?? "The side chat's model is no longer offered: choose another in the menu below, or sign in to its provider again in Settings › Providers, then ask again."
		: "The side chat's model was no longer offered when this was asked.";
	return { failure: { reason: failure.reason, detail } };
}

/**
 * What a side chat takes at its next question, from what was chosen for its project, the last pick and the
 * orchestrator's: the first of the model picked for the project, the one last picked for any side chat, and the
 * orchestrator's that is offered now. A thinking level chosen for the project goes with whichever it is; with none
 * chosen, the one that came with it (the model's own, for one picked). A level the model does not take is not carried to
 * it: the one that came with it, if the model takes that, else the model's own, is what the question is asked at, and
 * what `next` says; the level chosen stays chosen. Asks nothing: what is offered is as last asked (`askOffered`).
 */
function nextOf(chosen: SideChatChosen | undefined, last: SideChatModel | undefined, orchestrator: SideChatModel): SideChatNext {
	const thinking = (model: ModelRef, otherwise: string | null) => thinkingFor(catalogOf(model)?.thinkingLevels, chosen?.thinkingLevel, otherwise, defaultThinking(model));
	const tiers: [SideChatModel | undefined, SideChatNext["from"]][] = [
		[chosen?.model === undefined ? undefined : { model: chosen.model, thinkingLevel: defaultThinking(chosen.model) }, "project"],
		[last, "last"],
		[orchestrator, "orchestrator"],
	];
	let gone: ModelRef | null = null;
	for (const [tier, from] of tiers) {
		if (tier === undefined) continue;
		if (isOffered(tier.model)) return { next: { model: { ...tier.model }, thinkingLevel: thinking(tier.model, tier.thinkingLevel) }, from, gone };
		// A model that an earlier pi² ran on the Mac, or one added by hand that cannot be set up now, is held, not passed by
		// for a later tier's (#1736, #1751, `heldChoice` in defaultmodel.ts): the question ends unanswered, asking for another
		// model, until one is chosen. `gone` then names the tier held, even after an earlier tier was passed by
		// (a project's pick signed out, say), since it is what stops the question; signing in to the earlier one would not.
		// (After `gone ??=`: `heldChoice` is a type guard, so its false branch would narrow the model away.)
		gone ??= { ...tier.model };
		if (heldChoice(tier.model)) return { next: { model: { ...NO_MODEL }, thinkingLevel: null }, from: "none", gone: { ...tier.model } };
	}
	return { next: { model: { ...NO_MODEL }, thinkingLevel: null }, from: "none", gone };
}

// ---- A test's gate on the availability check (`PI2_SIDE_CHAT_OFFERED_GATE`, testswitches.ts; engine/test/sidechat.ts)

let gateRefused = false;

/**
 * The gate's file, honoured only in a development engine (`testSwitch`), and while it exists, as every gate's is
 * (backup.ts, carryover.ts, processes.ts); and only as a direct child of the data folder: any other is ignored, and said
 * once in engine.log. Undefined without it.
 */
function offeredGate(): string | undefined {
	const file = testSwitch("PI2_SIDE_CHAT_OFFERED_GATE");
	if (file === undefined || parts === undefined) return undefined;
	if (dirname(resolve(file)) !== resolve(parts.home)) {
		if (!gateRefused) engine?.log("PI2_SIDE_CHAT_OFFERED_GATE does not name a file in this engine's data folder: the side chat's availability check takes no gate");
		gateRefused = true;
		return undefined;
	}
	// A regular file alone (a link followed): a folder or anything else at its path is no gate.
	return statSync(file, { throwIfNoEntry: false })?.isFile() === true ? file : undefined;
}

type OfferedGateCheck = `open ${string}` | `configure ${number} ${"model" | "thinking"}` | "providersChanged";
type GateAnswers = Awaited<ReturnType<Parts["offered"]>>;

/**
 * The first `fail <provider>` line makes that provider's check fail at every check while it is there. `hold` takes the first check,
 * or `hold <check>` takes only the named check; a provider update can also require `offering <provider>` in its answer.
 * The first match writes its identity to `<file>.started` and waits for `go` or for the gate file to be gone.
 * It holds a check after the providers answered and before their answers are kept, outside any commit.
 */
async function atGate(file: string, asked: GateAnswers, check: OfferedGateCheck | "other"): Promise<{ asked: GateAnswers; held?: string }> {
	// A read that fails, for any reason, is no gate: nothing is thrown out of the check.
	const lines = () => {
		try {
			return readFileSync(file, "utf8").split("\n").map((line) => line.trim());
		} catch {
			return [];
		}
	};
	const control = lines();
	const failed = control.find((line) => line.startsWith("fail "))?.slice(5).trim();
	const answered = asked.map((one) => (one.provider === failed ? { provider: one.provider, models: undefined } : one));
	const offering = check === "providersChanged" ? answered.find(({ provider, models }) =>
		models !== undefined && models.length > 0 && control.includes(`hold ${check} offering ${provider}`)) : undefined;
	const held = offering === undefined ? check : `${check} offering ${offering.provider}`;
	if ((!control.includes("hold") && !control.includes(`hold ${held}`)) || existsSync(`${file}.started`)) return { asked: answered };
	writeFileSync(`${file}.started`, `${held}\n`);
	while (existsSync(file) && !lines().includes("go")) await new Promise((resume) => setTimeout(resume, 20));
	return { asked: answered, held };
}

/**
 * The thinking level a question is asked at, of the levels its model takes (`taken`, undefined while not known): the one
 * chosen for the project, else the one that came with the model (`otherwise`), else the model's own (`own`), each only if
 * the model takes it; with none of them, none (null). Exported for engine/test/sidechat.ts.
 */
export function thinkingFor(taken: readonly string[] | undefined, chosen: string | null | undefined, otherwise: string | null, own: string | null): string | null {
	const takes = (level: string | null) => level === null || taken === undefined || taken.includes(level);
	const level = chosen !== undefined ? chosen : otherwise;
	for (const candidate of [level, otherwise, own]) if (takes(candidate)) return candidate;
	return null;
}

/** What project `projectId`'s side chat takes at its next question (`nextOf`), as the projects were last stored. Read in commits (`followAgent`). */
export function sideChatNext(projectId: string): SideChatNext {
	const { chosen, last } = sideChatModelsOf(projectId);
	return nextOf(chosen, last, parts!.orchestrator(projectId));
}

/** What a side chat's question ends with when not one model it could take is offered: its `NO_MODEL` outcome, said plainly. */
export const NO_SIDE_CHAT_MODEL =
	"No model is available for the side chat: sign in to its provider again in Settings › Providers, or choose a model that is offered in the menu below, then ask again.";

/** The same outcome, read in a side chat put away, which has no menu to choose from. */
export const NO_SIDE_CHAT_MODEL_THEN = "No model was available for the side chat when this was asked.";

/** Bounds on what a choice may name, before it is looked up. */
const NAME_CHARS = 300;
const LEVEL_CHARS = 20;

/** The entry in this request's own catalog, not a cached answer from an earlier check. */
function checkedOffered(check: Check, model: ModelRef, device?: string): OfferedModel {
	const notAvailable = () => new Error(device === undefined ? `Model is not available: ${model.provider}/${model.modelId}` : MODEL_NOT_OFFERED);
	const notChecked = () => new Error(device === undefined ? `pi² could not check what ${model.provider} offers just now. Try again in a moment.` : MODEL_NOT_OFFERED);
	if (check.at !== providerChanges) throw notChecked();
	if (!check.answers.has(model.provider)) throw notAvailable();
	const models = check.answers.get(model.provider);
	if (models === undefined) throw notChecked();
	const found = models.find((one) => one.modelId === model.modelId);
	if (found === undefined) throw notAvailable();
	return found;
}

/** Read the catalog outside the commit; give Carry On a synchronous check to make at its write. */
export async function checkSideChatCarryOn(device: string, model: ModelRef): Promise<() => void> {
	const check = await askOffered();
	return () => {
		const standing = deviceHolds(device);
		if (standing !== null) throw new Error(standing);
		const entry = checkedOffered(check, model, device);
		const why = deviceDefaultRefusal(device, model, [{ provider: entry.provider, id: entry.modelId }]);
		if (why !== null) throw new Error(why);
	};
}

/**
 * `conversation.configure` of side chat `id` (main.ts): its model, its thinking level, or both, chosen for its project's
 * side chats from their next question. The providers are asked first, outside the commit, and the model a choice is for
 * must be in what its provider answered to this very check (not kept from an earlier one): a model picked, found by its
 * provider and id and stored as the catalog names it, which also makes it the one last picked for any side chat; or, for
 * a thinking level alone, the model the next question runs on, while the model goes on following the project's pick, the
 * last one, or the orchestrator's. The commit then reads what is stored, merges in only the fields this request gave,
 * checks the level against that record, and takes the last pick from it, so that two choices made at once both hold.
 * Its folder and tools are pi²'s. Refused for a side chat put away, checked again in that commit, so that nothing can
 * change the project's choice through a side chat in the Archive. A device's standing and model eligibility are checked
 * at the write. Answers whether anything was chosen.
 */
export async function chooseSideChatModel(id: number, meta: Meta, params: Record<string, unknown>, client?: Client): Promise<boolean> {
	if (params.cwd !== undefined || params.access !== undefined || params.web !== undefined) throw new Error(SIDE_CHAT_REFUSALS.configure);
	if (meta.sideChat === undefined) throw new Error("Not a side chat");
	if (meta.deleted === true || meta.archivedAt !== undefined) throw new Error(SIDE_CHAT_REFUSALS.putAway);
	const projectId = meta.sideChat.projectId;
	liveProjectOf({ projects: allProjects() }, projectId);
	if (params.model === undefined && params.thinkingLevel === undefined) return false;
	if (parts === undefined || engine === undefined) throw new Error("The engine is still starting. Try again in a moment.");
	const level = params.thinkingLevel;
	if (level !== undefined && level !== null && (typeof level !== "string" || level === "" || level.length > LEVEL_CHARS)) throw new Error("thinkingLevel must be a thinking level's name, or null");
	let wanted: ModelRef | undefined;
	if (params.model !== undefined) {
		const { provider, modelId } = (params.model ?? {}) as Partial<ModelRef>;
		if (typeof provider !== "string" || typeof modelId !== "string" || provider.length > NAME_CHARS || modelId.length > NAME_CHARS) throw new Error("model must be { provider, modelId }");
		wanted = { provider, modelId };
	}
	const check = await askOffered(() => `configure ${id} ${wanted === undefined ? "thinking" : "model"}`);
	const device = client?.device?.id;
	const found = device !== undefined || wanted === undefined ? undefined : checkedOffered(check, wanted);
	const picked = found === undefined ? wanted : { provider: found.provider, modelId: found.modelId };
	const said = await engine.harness().commit(async (tx) => {
		// Still open as the choice is stored: archived or deleted since it was asked, nothing is stored.
		const stored = (await tx.doc(Library)).conversations[String(id)];
		if (stored?.sideChat?.projectId !== projectId || stored.deleted === true || stored.archivedAt !== undefined) throw new Error(SIDE_CHAT_REFUSALS.putAway);
		// What is stored now, with only the fields this request gave merged in.
		const doc = await tx.doc(Projects);
		const before = Object.hasOwn(doc.sideChatModels ?? {}, projectId) ? doc.sideChatModels![projectId] : undefined;
		// Plain values, never the commit's own copy of the stored record, so that what is written can be cloned.
		const kept = before?.model === undefined ? undefined : { provider: before.model.provider, modelId: before.model.modelId };
		const chosen: SideChatChosen = {
			...(picked !== undefined ? { model: picked } : kept !== undefined ? { model: kept } : {}),
			...(level !== undefined ? { thinkingLevel: level } : before?.thinkingLevel !== undefined ? { thinkingLevel: before.thinkingLevel } : {}),
		};
		// The model the level is for: the one picked, or the one the next question runs on; its provider's own answer
		// to this request's check, still current, is what the choice rests on, a thinking level alone (null too) as well.
		const coming = nextOf(before, doc.lastSideChatModel, parts!.orchestrator(projectId));
		if (device !== undefined) {
			const why = deviceHolds(device);
			if (why !== null) throw new Error(why);
			if (isLegacySideChat(stored)) throw new Error(UNKNOWN_DEVICE_CONVERSATION);
		}
		if (picked === undefined && coming.from === "none") throw new Error(device === undefined ? NO_SIDE_CHAT_MODEL : MODEL_NOT_OFFERED);
		const intended = picked ?? coming.next.model;
		if (device === undefined && picked !== undefined && parts!.isUnlisted?.(picked) &&
			(coming.from === "none" || coming.next.model.provider !== picked.provider || coming.next.model.modelId !== picked.modelId)) {
			throw new Error(`Model is not available: ${picked.provider}/${picked.modelId}`);
		}
		const entry = checkedOffered(check, intended, device);
		if (typeof level === "string" && !entry.thinkingLevels.includes(level)) throw new Error(`${intended.modelId} has no thinking level “${level}”.`);
		const last = picked === undefined ? undefined : { model: picked, thinkingLevel: chosen.thinkingLevel !== undefined ? chosen.thinkingLevel : defaultThinking(picked) };
		if (device !== undefined) {
			const why = deviceDefaultRefusal(device, intended, [{ provider: entry.provider, id: entry.modelId }]);
			if (why !== null) throw new Error(why);
		}
		setSideChatModel(doc, projectId, chosen, last);
		return chosen;
	}, engine.context());
	await reloadProjects();
	engine.log(`project ${projectId}: side chats ${picked === undefined ? "keep their model" : `answer on ${picked.provider}/${picked.modelId}`}${said.thinkingLevel === undefined || said.thinkingLevel === null ? "" : ` (thinking ${said.thinkingLevel})`} from their next question`);
	return true;
}

// ---- When the project changes (6.7)

/**
 * Put away every open side chat of a project archived or deleted in `projects` (the document as a commit left it, which
 * projects.ts's own copy may not have read yet): a run going is stopped, as archiving does.
 */
async function putAwayGone(projects: ProjectsDoc["projects"]): Promise<void> {
	const running = engine!;
	const conversations = running.library().conversations;
	for (const [key, meta] of Object.entries(conversations)) {
		if (meta.sideChat === undefined || meta.deleted === true || meta.archivedAt !== undefined) continue;
		const project = projects[meta.sideChat.projectId];
		if (project !== undefined && project.deletedAt === undefined && project.archivedAt === undefined) continue;
		const id = Number(key);
		const conv = await running.harness().conversation(id as unknown as ConversationId, running.context());
		await conv?.abort(running.context());
		await running.harness().commit(async (tx) => {
			const stored = (await tx.doc(Library)).conversations[key];
			if (stored !== undefined && stored.archivedAt === undefined) stored.archivedAt = Date.now();
		}, running.context());
		running.log(`project ${meta.sideChat.projectId} was archived or deleted: side chat ${id} put away`);
	}
}

// ---- The feature

/** Refused requests every conversation has (6.7's table), in its words: for main.ts. */
export const SIDE_CHAT_REFUSALS = {
	unarchive: "A side chat is not brought back: open a new one from its project's hub.",
	fork: "A side chat cannot be forked.",
	configure: "A side chat's folder and tools are set by pi²: only its model and thinking level can be chosen.",
	putAway: "This side chat is put away: choose the model in its project's open side chat.",
} as const;

export const UNKNOWN_DEVICE_CONVERSATION = "Unknown conversation.";
export const UNKNOWN_DEVICE_SUBMISSION = "No such submission.";

/**
 * Before a message is taken into side chat `meta` (main.ts's `submit` and `continue`): refused once its project is
 * archived or deleted, before the side chat has been put away.
 */
export function refuseSideChatMessage(meta: Meta | undefined): void {
	if (meta?.sideChat === undefined) return;
	liveProjectOf({ projects: allProjects() }, meta.sideChat.projectId);
}

/** The channel-only rows (iphone.md 4.2); these parameters narrow the general device rows in answers.ts. */
const SIDE_CHAT_PARAMS: Readonly<Record<string, readonly string[]>> = {
	"sideChat.open": ["projectId"],
	"conversation.open": ["id", "newestFirst", "tail"],
	"conversation.older": ["id"],
	"conversation.close": ["id"],
	"submission.get": ["id", "submissionId"],
	"conversation.image": ["id", "entryId", "index"],
	submit: ["id", "text", "attachments", "mode", "requestId"],
	continue: ["id"],
	abort: ["id"],
	withdraw: ["submissionId"],
	"conversation.configure": ["id", "model", "thinkingLevel"],
	"conversation.archive": ["id"],
	"conversation.reset": ["id", "note"],
	...DEVICE_BANNER_PARAMS,
};

export function deviceSideChatAllowed(method: string, params: Record<string, unknown>, path: DevicePath): boolean {
	if (path === "mailbox" || !Object.hasOwn(SIDE_CHAT_PARAMS, method)) return false;
	if (Object.keys(params).some((key) => !SIDE_CHAT_PARAMS[method]!.includes(key))) return false;
	if (method === "sideChat.open") return typeof params.projectId === "string";
	if (method === "conversation.configure") {
		return (params.model === undefined || modelRef(params.model)) &&
			(params.thinkingLevel === undefined || params.thinkingLevel === null || typeof params.thinkingLevel === "string");
	}
	if (method === "conversation.carryOn") return deviceCarryOnShape(params);
	return true;
}

/** A side chat is an absent target unless it is device-visible and its open-chat row lets this request through. */
export async function deviceSideChatRefusal(method: string, params: Record<string, unknown>, path: DevicePath, stillPaired: () => boolean = () => true, admittedSubmissionOwner?: (id: number) => void): Promise<string | undefined> {
	const fields = deviceConversationParams(method);
	if (fields === undefined || (method === "sideChat.open" && !deviceSideChatAllowed(method, params, path))) return ONLY_ON_THE_MAC;
	if (engine === undefined) return undefined;
	const running = engine;
	const allowed = deviceSideChatAllowed(method, params, path);
	const absent = (id: unknown) => {
		if (typeof id !== "number" || !Number.isSafeInteger(id)) return false; // The handler validates the parameter's shape.
		const meta = running.library().conversations[String(id)];
		return meta === undefined || isLegacySideChat(meta) || (isOpenSideChat(meta) && !allowed);
	};
	for (const field of fields) {
		const value = params[field];
		if (field === "ids" || field === "chats") {
			if (Array.isArray(value) && value.some(absent)) return UNKNOWN_DEVICE_CONVERSATION;
		} else if (field === "submissionId") {
			if (!isSubmissionId(value)) continue;
			// Read the record in a transaction with no writes. Looking up a handle then asking for its status
			// would read the record twice only when it exists.
			const submission = await running.harness().commit((tx) => tx.submission(value as SubmissionId), running.context());
			if (!stillPaired()) return undefined; // The caller reports the device's ineligibility.
			if (submission === undefined) return UNKNOWN_DEVICE_SUBMISSION;
			const ownerId = Number(submission.conversationId);
			if (absent(ownerId) ||
				(method === "submission.get" && params.id !== ownerId && (isOpenSideChatId(ownerId) || isOpenSideChatId(params.id)))) return UNKNOWN_DEVICE_SUBMISSION;
			// Report only the owner verified by this read, after the pairing and visibility checks.
			admittedSubmissionOwner?.(ownerId);
		} else if (absent(value)) return UNKNOWN_DEVICE_CONVERSATION;
	}
	return undefined;
}

export const sideChat: Feature = (given, running) => {
	host = given;
	engine = running;
	let sweeping = Promise.resolve();
	const sweep = (projects: ProjectsDoc["projects"]) => {
		sweeping = sweeping.then(() => putAwayGone(projects)).catch((error) => running.log("side chat: could not put away a side chat of a project archived or deleted:", error instanceof Error ? error.message : error));
	};
	return {
		tools: [projectReadTool()],
		// Offered to no agent: a side chat's tools are fixed (main.ts gives it `sideChatTools()`), and no other conversation's include it.
		toolNames: () => [],
		sections: [
			section("side_chat", async (input, context) => {
				const meta = given.meta(input.conversationId);
				if (meta?.sideChat === undefined) return undefined;
				const project = allProjects()[meta.sideChat.projectId];
				if (project === undefined || project.deletedAt !== undefined) return undefined;
				const agent = given.agent(project.orchestratorId);
				const name = agent?.name ?? "an agent that was deleted";
				const memory = await input.read.snapshot(Memory, context);
				const current = project.conversation === null ? undefined : running.library().conversations[String(project.conversation)];
				const own = await input.read.snapshot(AgentDoc, input.conversationId, context);
				const files = parts !== undefined && sideChatFileAccess(sideChatFileRoot(meta.sideChat, own?.cwd, parts.workspace) !== null, agent, current);
				return sideChatSection(project, name, projectRulesSection(project.id, true), notesText(memory, project), files);
			}),
		],
		// Where its next question's model comes from, and a model chosen that is not offered now, for the pane (#1347).
		// `next` is what its next question runs on, not what an answer being written runs on, which `agent.model` says then.
		// The stand-in model's failures are said in words where any conversation's state is made (conversationevents.ts).
		state: (view, meta) => {
			if (meta?.sideChat === undefined) return {};
			const { runFailure } = (view.docs["pi.live"] ?? {}) as { runFailure?: Pick<RunFailure, "reason" | "detail"> };
			const failure = staleModelFailure(runFailure, meta);
			if (!isOpenSideChat(meta) || parts === undefined) return failure;
			const { next, from, gone } = sideChatNext(meta.sideChat.projectId);
			// Ended on the stand-in because a choice is held (`gone`, the tier that holds it, #1736, #1751): said as held, as for
			// the model itself above, not as a sign-in.
			const held = from === "none" && gone !== null && runFailure?.reason === "no_model" && noModelWords(runFailure.detail, meta) !== undefined ? heldWords(gone) : undefined;
			return { ...failure, ...(held === undefined ? {} : { failure: { reason: "no_model", detail: held } }), sideChatModel: { from, gone, next: from === "none" ? null : { ...next.model, thinkingLevel: next.thinkingLevel } } };
		},
		// Every change of a provider is announced through here too: the count moves (again, for those main.ts moved first).
		providersChanged: () => {
			sideChatProvidersMoved();
			void askOffered(() => "providersChanged");
		},
		start: async () => {
			void askOffered();
			running.harness().observeCommits({
				advance: ({ changes }) => {
					for (const change of changes as readonly CommitChange[]) {
						if (change.type === "entry") heard(change.value as EntryRecord);
						else if (change.type === "document" && change.kind === "change" && change.record.kind === "pi2.projects") {
							const doc = change.value as unknown as ProjectsDoc;
							forgetEarlier(doc);
							sweep(doc.projects);
						}
					}
				},
				end: () => {},
			});
			// Once every feature has started, the projects among them.
			void given.ready.then(() => sweep(allProjects()));
		},
		handlers: {
			"sideChat.open": async (params, client) => openSideChat(params, client as Client | undefined),
		},
	};
};
