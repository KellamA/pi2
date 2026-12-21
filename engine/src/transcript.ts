// A conversation's entries as the app is sent them (#483, moved from main.ts): each stored entry made into an item of
// the transcript (`toItem`), with the text, pictures and tool calls it holds. Plain functions of an entry; the
// conversation's state and its events are conversationevents.ts's.

import type { EntryRecord } from "@earendil-works/pi-durable";
import { type AttachmentNote, readUserEntryData } from "./attachments.ts";
import { BACKGROUND_ENTRY, backgroundMarker, backgroundMarkerDetails } from "./background.ts";
import { type CompactionMarker, compactionMarker } from "./compaction.ts";
import { githubItem } from "./github.ts";
import { CARRY_ON_ENTRY } from "./limitwait.ts";
import { NETWORK_RESUMED_ENTRY } from "./networkwait.ts";
import { projectItem } from "./orchestrator.ts";
import { sideChatItem } from "./sidechat.ts";
import type { EntryWakeContext } from "./remote.ts";
import { SUBCHATS_ENTRY, subChatsMarker } from "./subchats.ts";
import type { TeamWakePart } from "./teamwake.ts";
import { isMessageId } from "./teamwakefordevice.ts";
import { THINKING_RETRY_ENTRY } from "./thinkingretry.ts";
import type { OutsideCallLookup, OutsideEntryMark } from "./watchers.ts";
import { WAKE_ENTRY, WAKE_NOTE, wakeMarker, wakeMarkerDetails, wakeNoteMarker } from "./wakes.ts";
import { SETUP_ENTRY, setupItem } from "./worktrees.ts";

/**
 * The line a conversation kept when a model pi² ran on this Mac was started again during an answer. Nothing writes it
 * since that hosting was removed (#1738); an older conversation still shows the ones it has.
 */
const LOCAL_RETRY_ENTRY = "pi2.localRetry";

export function textOf(content: unknown, markImages = true): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block) => (block?.type === "text" && typeof block.text === "string" ? block.text : block?.type === "image" && markImages ? "[image]" : "")).join("");
}

export function imagesOf(content: unknown): { data: string; mimeType: string }[] {
	if (!Array.isArray(content)) return [];
	return content.flatMap((block) => (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string" ? [{ data: block.data, mimeType: block.mimeType }] : []));
}

type ToolCall = { callId: string; name: string; arguments: unknown };
export type Item = { outsideText?: true | OutsideEntryMark } & (
	| { id: number; kind: "user"; text: string; attachments: AttachmentNote[]; images: number }
	| { id: number; kind: "assistant"; text: string; thinking: string; toolCalls: ToolCall[]; stop: string; error: string | null; model: string | null }
	| { id: number; kind: "tool"; callId: string; name: string; text: string; isError: boolean; details: unknown; images: number }
	| { id: number; kind: "marker"; text: string; details?: { background?: { id: string }; wake?: { text: string }; answers?: { need: string; ended: string; label?: string }[]; compaction?: CompactionMarker }; data?: { items: TeamWakeItem[] } }
	| ReturnType<typeof setupItem>
);

export type AssistantLike = { content?: unknown; stopReason?: string; errorMessage?: string; model?: string };

export function assistantParts(message: AssistantLike): { text: string; thinking: string; toolCalls: ToolCall[] } {
	const blocks = Array.isArray(message.content) ? message.content : [];
	return {
		text: textOf(message.content),
		thinking: blocks.map((b) => (b?.type === "thinking" && typeof b.thinking === "string" ? b.thinking : "")).join(""),
		toolCalls: blocks.filter((b) => b?.type === "toolCall").map((b) => ({ callId: String(b.id), name: String(b.name), arguments: b.arguments ?? {} })),
	};
}

/** A tool result's `details`, wherever this version of pi durable keeps them on the entry. */
function detailsOf(entry: EntryRecord): unknown {
	const data = entry.data as { details?: unknown } | undefined;
	const message = entry.model?.[0] as { details?: unknown } | undefined;
	return data?.details ?? message?.details ?? null;
}

/**
 * Which Needs you items a wake answered, and how (the wake kind `answer`, needs.ts): the item's id and a few words
 * ("was allowed"), for the conversation's page to turn the card that asked into a line with its outcome (#474).
 */
export function answeredNeeds(data: unknown): { need: string; ended: string; label?: string }[] {
	return wakeAnswerItems(data)
		.filter((item) => typeof item.ref === "string" && typeof item.ended === "string")
		.map((item) => ({ need: item.ref as string, ended: item.ended as string, ...(typeof item.label === "string" ? { label: item.label } : {}) }));
}

/** A wake's data items of the answer kind, as stored (wakes.ts): unchecked apart from their kind. */
function wakeAnswerItems(data: unknown): { ref: unknown; ended: unknown; label: unknown }[] {
	const items = data !== null && typeof data === "object" && Array.isArray((data as { items?: unknown }).items) ? (data as { items: unknown[] }).items : [];
	return items.filter((item): item is { ref: unknown; ended: unknown; label: unknown } => item !== null && typeof item === "object" && (item as { kind?: unknown }).kind === "answer");
}

/** The label a wake's data gives the Needs you item `need` ("the request “…”"), where it has one. */
export function wakeLabel(data: unknown, need: string): string | undefined {
	const item = wakeAnswerItems(data).find((one) => one.ref === need);
	return typeof item?.label === "string" ? item.label : undefined;
}

/** Decorate only a transcript page, after its boundaries are fixed. Exports and unregistered readers use `toItem` alone. */
export function withOutsideText(entry: EntryRecord, item: Item, device: boolean, calls?: OutsideCallLookup): Item {
	let mark: OutsideEntryMark | true | undefined;
	let payload = false;
	if (entry.kind === WAKE_ENTRY) {
		const outside = (entry.data as { outside?: OutsideEntryMark } | undefined)?.outside;
		if (outside?.kind !== "wake") return item;
		mark = outside;
		if (device) {
			const blocks = entry.model?.[0]?.content;
			payload = Array.isArray(blocks) && textOf([blocks[outside.block]], false) !== "";
		}
	} else if (item.kind === "tool") {
		const message = entry.model?.[0];
		const found = calls?.(entry.conversationId, item.callId);
		// A failed read marks all results locally; only an exact MCP receipt can prove device visibility.
		if (found === true || (entry.kind === "pi.tool-result" && item.name.startsWith("mcp__") &&
			message?.role === "toolResult" && typeof message.toolCallId === "string")) mark = found;
		payload = item.text !== ""; // Images are fetched separately, not sent in a transcript line.
	}
	if (mark === undefined || (device && (!payload || mark === true))) return item;
	return { ...item, outsideText: device ? mark : true };
}

/**
 * What a device's page may say of the wake `entry` is (#1382), shown as conversation `shown` (the version shown, never the
 * feed's id): read from the committed entry alone, once the page is cut. Only a wake committed in the conversation shown
 * has any, since a fork, or a chat's version, shows its parent's entries as given to the parent; and only its team items
 * whose stored `team.message` is their `ref`, each once. Undefined where none is proven.
 */
export function teamWakeContext(entry: EntryRecord, shown: number): EntryWakeContext | undefined {
	if (entry.kind !== WAKE_ENTRY || !Number.isSafeInteger(shown) || shown <= 0 || Number(entry.conversationId) !== shown) return undefined;
	const items = (entry.data as { items?: unknown } | null | undefined)?.items;
	if (!Array.isArray(items)) return undefined;
	const refs = items.flatMap((one) => {
		const item = one !== null && typeof one === "object" && !Array.isArray(one) ? (one as { kind?: unknown; ref?: unknown; team?: unknown }) : undefined;
		const team = item?.team !== null && typeof item?.team === "object" ? (item.team as { message?: unknown }) : undefined;
		return item?.kind === "team" && isMessageId(item.ref) && team?.message === item.ref ? [item.ref] : [];
	});
	// A message given twice in one wake is no wake pi² made: neither is proven.
	const messages = refs.filter((ref) => refs.indexOf(ref) === refs.lastIndexOf(ref));
	return messages.length === 0 ? undefined : { conversation: shown, messages };
}

/** One `team` item of a wake as the Mac's app is sent it on a transcript page (#1382, projects.md 15.8, "What the apps read"). */
export type TeamWakeItem = { kind: "team"; ref: string; label?: string; ended?: string; team: TeamWakePart };

const TEAM_ID = /^[pt]-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const HANDOFF_ID = /^h[1-9][0-9]{0,14}$/u;

function ownField(value: unknown, key: string): unknown {
	return value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/**
 * The committed `team` of a wake's item whose ref is `ref`, field by field and only as wakes.ts's `deliverNow` writes it
 * (teamwake.ts's `wakePart`): undefined where any field is not, never a part of one. The body is the one on the entry,
 * as given to this conversation; nothing is looked up.
 */
function committedTeamPart(value: unknown, ref: string): TeamWakePart | undefined {
	const message = ownField(value, "message"), kind = ownField(value, "kind"), from = ownField(value, "from");
	const handoff = ownField(value, "handoff"), outcome = ownField(value, "outcome"), text = ownField(value, "text");
	if (message !== ref || (kind !== "message" && kind !== "report" && kind !== "ask" && kind !== "cancel")) return undefined;
	if (typeof from !== "string" || !TEAM_ID.test(from)) return undefined;
	if (handoff !== null && (typeof handoff !== "string" || !HANDOFF_ID.test(handoff))) return undefined;
	if (outcome !== undefined && (kind !== "report" || (outcome !== "done" && outcome !== "failed" && outcome !== "blocked" && outcome !== "progress"))) return undefined;
	if (text !== undefined && (handoff !== null || (kind !== "message" && kind !== "report") || typeof text !== "string" || text.length < 1 || text.length > 20_000)) return undefined;
	return { message, kind, from, handoff, ...(outcome === undefined ? {} : { outcome }), ...(text === undefined ? {} : { text }) };
}

/**
 * The team items wake `entry` gave, shown as conversation `shown` (#1382): those its proven context names
 * (`teamWakeContext`), in the order the wake holds them, each built field by field from the committed item, never a copy
 * of the entry's data. Undefined where none is proven. The Mac's app's page has them (`withTeamWake`); they are also
 * what a device's page would carry for the projection of `data.items[].team`, which is not registered yet.
 */
export function teamWakeItems(entry: EntryRecord, shown: number): TeamWakeItem[] | undefined {
	const context = teamWakeContext(entry, shown);
	if (context === undefined) return undefined;
	const items = ownField(entry.data, "items");
	if (!Array.isArray(items)) return undefined;
	const found = items.flatMap((one): TeamWakeItem[] => {
		const ref = ownField(one, "ref"), label = ownField(one, "label"), ended = ownField(one, "ended");
		if (ownField(one, "kind") !== "team" || typeof ref !== "string" || !context.messages.includes(ref)) return [];
		const team = committedTeamPart(ownField(one, "team"), ref);
		if (team === undefined) return [];
		return [{ kind: "team", ref, ...(typeof label === "string" ? { label } : {}), ...(typeof ended === "string" ? { ended } : {}), team }];
	});
	return found.length === 0 ? undefined : found;
}

/**
 * Item `item` of `entry` on a page of the Mac's own app (#1382): a wake with the team items it gave (`teamWakeItems`) as
 * `data.items`; else the item itself. A copy, so that what another connection is sent never changes. Never for an export,
 * a search, a device or a local connection the engine does not take for the app's: conversationevents.ts asks.
 */
export function withTeamWake(entry: EntryRecord, item: Item, shown: number): Item {
	if (item.kind !== "marker" || item.id !== Number(entry.id)) return item;
	const items = teamWakeItems(entry, shown);
	return items === undefined ? item : { ...item, data: { items } };
}

export function toItem(entry: EntryRecord): Item | undefined {
	const id = entry.id as unknown as number;
	if (entry.kind === "pi.reset") return { id, kind: "marker", text: "Context reset" };
	if (entry.kind === "pi.compaction") return { id, kind: "marker", ...compactionMarker(entry) };
	if (entry.kind === "pi2.compactionTooShort") return { id, kind: "marker", text: "There is too little here to summarise yet." };
	if (entry.kind === SETUP_ENTRY) return setupItem(id, entry.data);
	if (entry.kind === THINKING_RETRY_ENTRY || entry.kind === CARRY_ON_ENTRY || entry.kind === LOCAL_RETRY_ENTRY || entry.kind === NETWORK_RESUMED_ENTRY) return { id, kind: "marker", text: (entry.data as { text: string }).text };
	if (entry.kind === BACKGROUND_ENTRY) {
		// With the command's id, so the line can open the window with its output.
		const details = backgroundMarkerDetails(entry.data);
		return { id, kind: "marker", text: backgroundMarker(entry.data), ...(details === undefined ? {} : { details }) };
	}
	if (entry.kind === SUBCHATS_ENTRY) return { id, kind: "marker", text: subChatsMarker(entry.data) };
	// Show the same model input behind the line, including wakes stored before the row could open (#318).
	if (entry.kind === WAKE_ENTRY) {
		const content = textOf((entry.model?.[0] as { content?: unknown } | undefined)?.content);
		const answers = answeredNeeds(entry.data);
		const details = { ...wakeMarkerDetails(entry.data), ...(answers.length > 0 ? { answers } : {}), wake: { text: content } };
		return { id, kind: "marker", text: wakeMarker(entry.data), details };
	}
	if (entry.kind === WAKE_NOTE) return { id, kind: "marker", text: wakeNoteMarker(entry.data) };
	// What a project's orchestrator is told, and the line in a conversation the person wrote to (orchestrator.ts); a side
	// chat's brief (sidechat.ts).
	const told = entry.kind.startsWith("pi2.") ? (projectItem(entry) ?? githubItem(entry) ?? sideChatItem(entry)) : undefined;
	if (told !== undefined) return told;
	const message = entry.model?.[0] as (AssistantLike & { role?: string; toolCallId?: string; toolName?: string; isError?: boolean }) | undefined;
	if (message === undefined) return undefined;
	switch (message.role) {
		case "user": {
			// A message sent with attachments recorded what the person typed apart from the files' contents. Its pictures
			// are counted, as a tool result's are, and fetched one at a time.
			const own = readUserEntryData(entry);
			return { id, kind: "user", text: own?.text ?? textOf(message.content), attachments: own?.attachments ?? [], images: imagesOf(message.content).length };
		}
		case "assistant":
			return { id, kind: "assistant", ...assistantParts(message), stop: message.stopReason ?? "stop", error: message.errorMessage ?? null, model: message.model ?? null };
		case "toolResult":
			// Pictures are not sent with the transcript: the app is told how many there are and fetches one when it shows it.
			return { id, kind: "tool", callId: String(message.toolCallId), name: String(message.toolName), text: textOf(message.content, false), isError: message.isError === true, details: detailsOf(entry), images: imagesOf(message.content).length };
		default:
			return undefined;
	}
}
