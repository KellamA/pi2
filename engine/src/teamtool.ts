// The unwired team calls and hand-off store (docs/projects.md 15.3, 15.5).
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { defineDoc, type Harness, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { isPutAway } from "./archive.ts";
import { checkSwitchIn, PERMISSION_CHANGED, Projects, requireSwitch, type SwitchAsk, switchSiteIn } from "./projects.ts";
import { Agents, Library, runsAs } from "./state.ts";
import { aboveOf, directlyUnder, isWatcher, listNow, pathOf, storedTeamIn, teamName, teamOf, teamOfConversation, teamsOn, teamsUnder, type WorkRef } from "./teams.ts";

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

function ownedReceipt(receipt: TeamCallReceipt, from: TeamMessage["from"]): TeamCallReceipt {
	const sender = receipt.from;
	if (sender?.team !== from.team || sender.agentId !== from.agentId || sender.conversationId !== from.conversationId || sender.callId !== from.callId) throw new Error(PERMISSION_CHANGED);
	return receipt;
}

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

/** 15.5's checks, in order. The caller supplies no tool argument but action. */
export async function checkTeamCallerIn(tx: Tx, conversationId: number, action: string): Promise<TeamCaller> {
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
	const watcher = await isWatcher(team, tx);
	if (watcher && action !== "report") throw new Error("A watcher only reports, to the person: use team with report.");
	if (action !== "list" && !watcher && meta.access !== "ask" && meta.access !== "full") throw new Error("This agent's access does not let it speak for its team.");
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

function resultOf(receipt: TeamCallReceipt): TeamWriteResult {
	return { text: receipt.text, ...(receipt.opened ? { details: { handoff: receipt.handoff!, message: receipt.message } } : {}) };
}

async function startSiteIn(tx: Tx, caller: TeamCaller, site: TeamWriteSite, call: TeamCall): Promise<string> {
	const target = await storedTeamIn(tx, call.to);
	if (target?.projectId !== caller.projectId || target.removedAt !== undefined || target.paused !== undefined) throw new Error(PERMISSION_CHANGED);
	return JSON.stringify([await switchSiteIn(tx, caller.projectId, site.conversationId, caller.agentId, true), target.id, target.lead, target.above,
		await confirmedName(tx, caller.projectId, target.id), await listNow(target.id, tx)]);
}

/** No offering, admission, delivery or projection. The tool task supplies identity, never the model. */
export async function runTeamWrite(site: TeamWriteSite, args: TeamWriteArgs, resolveRef: ResolveTeamRef,
	askSwitch: typeof requireSwitch = requireSwitch): Promise<TeamWriteResult> {
	const { api, context, conversationId, task, callId } = site;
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
			return { receipt: replay !== undefined ? ownedReceipt(replay, fromFor(caller, site)) : await writePrepared(tx, task, await prepare(tx, caller, site, frozen, resolveRef)) };
		}
		const prepared = await prepare(tx, caller, site, frozen, resolveRef);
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
		const prepared = await prepare(tx, caller, site, frozen, resolveRef, true);
		if (!isDeepStrictEqual(prepared.call, plan.call)) throw new Error(PERMISSION_CHANGED);
		return resultOf(await writePrepared(tx, task, { ...prepared, call: plan.call }));
	}, context);
}
