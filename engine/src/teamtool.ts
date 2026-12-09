// The unwired hand-off store (docs/projects.md 15.3, 15.5). The tool supplies live standing and resolved refs.
import { homedir } from "node:os";
import { defineDoc, type TaskId, type Tx } from "@earendil-works/pi-durable";
import type { WorkRef } from "./teams.ts";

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
export type TeamCallReceipt = { text: string; message: string; handoff: string | null; opened: boolean };
export const TeamCallReceipts = defineDoc<{ results: Record<string, TeamCallReceipt> }>({
	kind: "pi2.teamToolCall", scope: "task", version: 1, initial: () => ({ results: {} }), checkpointWhen: () => true,
});
export const teamCallKey = (callId: string): string => `call:${callId}`;

const KEEP = 30 * 86_400_000;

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

function linked(doc: HandoffsDoc, call: Exclude<TeamCall, { kind: "message" }>, id: string): Handoff {
	const report = call.kind === "report";
	const old = Object.hasOwn(doc.handoffs, id) ? doc.handoffs[id] : undefined;
	if (old?.projectId !== call.projectId || (report ? old.to !== call.from.team || old.from !== call.to : old.from !== call.from.team || old.to !== call.to)) {
		throw new Error(`${id} was not given ${report ? "to" : "by"} your team.`);
	}
	if (old.state !== "open" && old.state !== "blocked") {
		const after = report ? "it takes no more reports" : call.kind === "ask" ? "there is nothing to ask" : "there is nothing to cancel";
		throw new Error(`${id} is ${old.state}: ${after}.`);
	}
	return old;
}

/** Call after checking current authority in the writing commit; let refusals abort it. Replay returns the original receipt. */
export async function recordTeamCallIn(tx: Tx, task: TaskId, call: TeamCall,
	answer: (message: Readonly<TeamMessage>, handoff: Readonly<Handoff> | undefined) => string, at = Date.now()): Promise<TeamCallReceipt> {
	const { results } = await tx.doc(TeamCallReceipts, task);
	const key = teamCallKey(call.from.callId);
	const prior = results[key];
	if (prior !== undefined) return { ...prior };

	const { kind, projectId, from, to } = call;
	if (to === "person" && (kind !== "report" || call.handoff !== undefined)) throw new Error("Only an unasked report goes to the person.");
	const home = (process.env.HOME || homedir()).replace(/\/+$/, "");
	const hideHome = (value: string) => home === "" ? value : value.split(home).join("~");
	const words = call.text ?? "";
	if (words.length > 20_000 || ((kind === "message" || kind === "report") && words.trim() === "")) throw new Error("A message must be 1 to 20,000 characters.");
	const text = hideHome(words);
	const opening = kind === "message" && call.inform !== true;
	if (kind === "message" && call.title !== undefined) {
		if (call.title.length > 200) throw new Error("A hand-off's title can be at most 200 characters.");
		if (call.title.trim() === "" || /[\n\r\v\f\u0085\u2028\u2029]/u.test(call.title)) throw new Error("A hand-off's title must be one line of 1 to 200 characters.");
	}
	const refs = kind === "message" || kind === "report" ? call.refs : undefined;
	if ((refs?.length ?? 0) > 20) throw new Error("Name at most 20 work items in one call.");
	const doc = await tx.doc(Handoffs);
	const old = kind !== "message" && call.handoff !== undefined ? linked(doc, call, call.handoff) : undefined;
	const count = opening ? 2 : 1;
	if (!Number.isSafeInteger(doc.next) || doc.next < 1 || doc.next > Number.MAX_SAFE_INTEGER - count) throw new Error("Hand-off ids are exhausted.");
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
	const receipt = { text: answer(message, handoff), message: id, handoff: message.handoff, opened: opening };
	if (handoff !== undefined) doc.handoffs[handoff.id] = handoff;
	doc.messages[id] = message;
	doc.next += count;
	pruneHandoffs(doc, at);
	results[key] = receipt;
	return { ...receipt };
}
