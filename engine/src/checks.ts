import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { types } from "node:util";
import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import { commandCheckRunning, prepareCommandLaunch, runCommandCheck } from "./checkprocess.ts";
import { defineNeedKind, GONE, needsIn, onAnswer, onPrepare, putNeed, type NeedAnswer } from "./needs.ts";
import { Projects } from "./projects.ts";
import { canonical, deviceActedForIn } from "./reach.ts";
import { Agents, Library } from "./state.ts";
import { folderNow, storedTeamIn, Teams } from "./teams.ts";
import { checkTeamCallerIn, type TeamCaller, type TeamProposalRules } from "./teamtool.ts";
import { prepareVariableValues, variableRevisionsIn, variableRevisionsNow } from "./variables.ts";
import type { WakeTarget } from "./wakeadmission.ts";
import type { BoundWake, FindResult, RunTicket } from "./wakeupruns.ts";
import { allowWakeup, defineWakeKind, saveWakeupIn, shownOf, wakeSiteIn, Wakeups, type WakeCard, type WakeDraft, type WakeKind, WakeKindRefusal, type WakeUp } from "./wakeups.ts";
import { markOutsideText } from "./watchers.ts";

export type CommandSpec = { command: string; variables: string[]; when: "nonempty" | "changed" };
export type DeviceCommandSpec = { when: CommandSpec["when"]; variableCount: number };

type DirectoryIdentity = Readonly<{ realPath: string; dev: bigint; ino: bigint }>;
export type CommandIdentity = Readonly<{
	lead: string;
	// Resolved and statted by the caller; null if the effective folder could not be established.
	directory: DirectoryIdentity | null;
	// Opaque stored revisions (including for unset names), never values or digests of values.
	variableRevisions: ReadonlyMap<string, string>;
}>;
export type CommandBinding = Readonly<{
	digest: string;
	handle: Readonly<{
		spec: Readonly<Omit<CommandSpec, "variables"> & { variables: readonly string[] }>;
		lead: string;
		directory: DirectoryIdentity;
		variableRevisions: readonly Readonly<{ name: string; revision: string }>[];
	}>;
}>;

/** Parse a command spec from decoded request data (15.8). The catalogue is the lead's names, whether set or not. */
export function parseCommandSpec(input: unknown, leadNames: ReadonlySet<string>): CommandSpec {
	const badSpec = "Use only the command, its wake condition and its selected variables.";
	if (input === null || typeof input !== "object" || types.isProxy(input)) throw new Error(badSpec);
	const prototype: unknown = Object.getPrototypeOf(input);
	if (prototype !== Object.prototype && prototype !== null) throw new Error(badSpec);
	if (Reflect.ownKeys(input).some((key) => key !== "command" && key !== "when" && key !== "variables")) throw new Error(badSpec);
	const command: unknown = Object.getOwnPropertyDescriptor(input, "command")?.value;
	const when: unknown = Object.getOwnPropertyDescriptor(input, "when")?.value;
	const chosen = Object.getOwnPropertyDescriptor(input, "variables");
	const selection: unknown = chosen === undefined ? [] : chosen.value;
	if (types.isProxy(selection)) throw new Error(badSpec);
	if (typeof command !== "string" || command.length === 0 || command.length > 20_000)
		throw new Error("A check's command must be 1 to 20,000 characters.");
	// Do not approve text that the launcher cannot pass through unchanged.
	if (command.includes("\0") || /[\uD800-\uDFFF]/u.test(command)) throw new Error("A check's command must be valid text with no NUL characters.");
	if (when !== "nonempty" && when !== "changed") throw new Error("Choose whether the check wakes on nonempty or changed output.");
	const badSelection = "Choose at most 32 distinct variable names from this lead.";
	if (!Array.isArray(selection) || selection.length > 32) throw new Error(badSelection);
	const names = new Set<string>();
	for (let index = 0; index < selection.length; index++) {
		const name: unknown = Object.getOwnPropertyDescriptor(selection, String(index))?.value;
		if (typeof name !== "string") throw new Error(badSelection);
		if (name.startsWith("__")) throw new WakeKindRefusal("A command check cannot use a variable whose name begins with two underscores.");
		if (names.has(name) || !leadNames.has(name)) throw new Error(badSelection);
		names.add(name);
	}
	return { command, variables: [...names], when };
}

/** Bind a parsed spec to an identity snapshot, without resolving a path or obtaining any variable values. */
const noLongerFits = "This check no longer fits its folder or variables: edit it, then allow it again.";

export function bindCommand(spec: CommandSpec, identity: CommandIdentity): CommandBinding {
	const changed = noLongerFits;
	const { directory, lead } = identity;
	if (directory == null || typeof lead !== "string" || lead.length === 0) throw new Error(changed);
	const { realPath, dev, ino } = directory;
	if (typeof realPath !== "string" || !isAbsolute(realPath) || realPath.includes("\0") ||
		typeof dev !== "bigint" || dev < 0n || typeof ino !== "bigint" || ino <= 0n) throw new Error(changed);
	const { command, when } = spec;
	const variables = Object.freeze([...spec.variables]);
	const variableRevisions = Object.freeze(variables.map((name) => {
		const revision = identity.variableRevisions.get(name);
		if (typeof revision !== "string" || revision.length === 0) throw new Error(changed);
		return Object.freeze({ name, revision });
	}));
	// A tuple preserves exact spec order and avoids rounding a filesystem's bigint device/inode identifiers.
	const digest = createHash("sha256").update(JSON.stringify([
		"pi2.command.v1", command, when, lead, realPath, dev.toString(), ino.toString(),
		variableRevisions.map(({ name, revision }) => [name, revision]),
	])).digest("hex");
	return Object.freeze({ digest, handle: Object.freeze({
		spec: Object.freeze({ command, when, variables }), lead, directory: Object.freeze({ realPath, dev, ino }), variableRevisions,
	}) });
}

/** A row is not an approval card. Keep only the two fields a device is allowed to read here. */
export function commandForDevice(spec: CommandSpec): DeviceCommandSpec {
	return { when: spec.when, variableCount: spec.variables.length };
}

export const CheckSeen = defineDoc<{ items: Record<string, {
	revision: number;
	commandDigest?: string;
	toolSeen?: Record<string, number>;
	workSeen?: { opened: string[]; labels: string[] };
	initialized: boolean;
}> }>({ kind: "pi2.checkSeen", scope: "session", version: 1, initial: () => ({ items: {} }), checkpointWhen: () => true });

type CommandBound = BoundWake & { readonly handle: CommandBinding["handle"] };
const folders = new WeakMap<BoundWake, string>();
const noRevisions: ReadonlyMap<string, string> = new Map();
const failures = {
	failed: "The command failed.", timeout: "The command timed out.", overflow: "The command output was too large.",
	interrupted: "The command was interrupted.", unavailable: "The check could not finish.", running: "The check could not finish.",
} as const;

async function commandSpecIn(tx: Tx, spec: unknown, { lead }: WakeTarget) {
	const { agents } = await tx.doc(Agents);
	const profile = Object.hasOwn(agents, lead) ? agents[lead] : undefined;
	if (!profile) throw new WakeKindRefusal(noLongerFits);
	return parseCommandSpec(spec, new Set(profile.variables?.map(({ name }) => name)));
}

// Match checkprocess.ts's final launch proof: the resolved path and the directory's type, device and inode.
function directoryAt(logical: string): DirectoryIdentity | null {
	const realPath = realpathSync.native(logical);
	const stat = lstatSync(realPath, { bigint: true });
	return stat.isDirectory() ? { realPath, dev: stat.dev, ino: stat.ino } : null;
}

function proveFolder(bound: BoundWake) {
	const folder = folders.get(bound);
	if (folder === undefined) return "unavailable";
	try {
		const now = directoryAt(folder), then = (bound as CommandBound).handle.directory;
		if (!now || now.realPath !== then.realPath || now.dev !== then.dev || now.ino !== then.ino) return "changed";
	} catch { return "unavailable"; }
}

async function commandBindingIn(tx: Tx, input: unknown, team: WakeTarget): Promise<CommandBound> {
	try {
		const spec = await commandSpecIn(tx, input, team);
		const logical = await folderNow(team.team, tx);
		const revisions = await variableRevisionsIn(tx, team.lead, spec.variables);
		if (!logical || !isAbsolute(logical) || !revisions) throw new WakeKindRefusal(noLongerFits);
		const binding = bindCommand(spec, { lead: team.lead, directory: directoryAt(logical), variableRevisions: revisions });
		folders.set(binding, logical);
		return binding;
	} catch { throw new WakeKindRefusal(noLongerFits); }
}

// The value snapshot stays in the process runner's private launch token, never in the ticket or approval.
const launches = new WeakMap<object, {
	ticket: RunTicket; bound: BoundWake; signal: AbortSignal;
	start(current: BoundWake): Promise<FindResult>;
}>();
const observed = new WeakMap<FindResult, { ticket: RunTicket; stdout: Buffer; when: CommandSpec["when"] }>();

function resetCommandSeen(seen: { commandDigest?: string; initialized: boolean } | undefined): void {
	if (seen === undefined) return;
	delete seen.commandDigest;
	seen.initialized = false;
}

export const commandWakeKind = {
	isCheck: true,
	carriesOutsideText: true,
	putCardIn: putCommandCardIn,
	forDevice: (spec) => commandForDevice(spec as CommandSpec),
	async check(tx, spec, team) { await commandSpecIn(tx, spec, team); },
	binding: commandBindingIn,
	busy: commandCheckRunning,
	async prepareRun(ticket, bound, signal) {
		if (!folders.has(bound) || ticket.binding !== bound.digest) return { ok: false, why: "unavailable" };
		const handle = (bound as CommandBound).handle;
		const names = handle.spec.variables;
		// A repair is not proof for this ticket. Never retry it or combine a value with another read's revision.
		let values: Awaited<ReturnType<typeof prepareVariableValues>>;
		try { values = names.length ? await prepareVariableValues(handle.lead, names) : new Map(); }
		catch { throw new Error("unavailable"); } // The wake runner logs a fixed category, not this read's native error.
		if (signal.aborted) return { ok: false, why: "unavailable" };
		if (!values) throw new Error("unavailable");
		let current: BoundWake | undefined;
		const launch = prepareCommandLaunch(handle, values, () => {
			const folder = current === undefined ? undefined : folders.get(current);
			const revisions = names.length ? variableRevisionsNow(handle.lead, names) : noRevisions;
			return folder !== undefined && revisions !== undefined ? { lead: (current as CommandBound).handle.lead, folder, revisions } : undefined;
		});
		if (!launch.ok) return launch;
		const prepared = Object.freeze({});
		launches.set(prepared, { ticket, bound, signal, async start(live) {
			current = live;
			const process = await runCommandCheck(handle, launch.launch, signal);
			if (!process.ok) return process.why === "changed" ? { changed: true } : { failed: failures[process.why] };
			const result: FindResult = { found: [] };
			observed.set(result, { ticket, stdout: process.stdout, when: handle.spec.when });
			return result;
		} });
		return { ok: true, prepared };
	},
	run(ticket, bound, signal, launch) {
		const key = launch?.prepared;
		const prepared = typeof key === "object" && key !== null ? launches.get(key) : undefined;
		if (!launch || !prepared || prepared.ticket !== ticket || prepared.bound !== bound || prepared.signal !== signal ||
			launch.current.digest !== ticket.binding || !folders.has(launch.current)) return Promise.resolve({ failed: failures.unavailable });
		launches.delete(key as object);
		return prepared.start(launch.current);
	},
	async completeIn(tx, ticket, result) {
		const observation = observed.get(result);
		if (!observation || observation.ticket !== ticket) return { failed: failures.unavailable };
		const { stdout, when } = observation;
		const digest = createHash("sha256").update(stdout).digest("hex");
		const { items } = await tx.doc(CheckSeen);
		const seen = items[ticket.id];
		const previous = seen?.revision === ticket.revision && seen.initialized ? seen.commandDigest : undefined;
		const text = when === "changed" && (previous === undefined || previous === digest) ? undefined : stdout.toString("utf8");
		const find = text === undefined || (when === "nonempty" && text.trim() === "") ? { found: [] }
			: text === "" ? { found: [], hit: true as const } : { found: [text] };
		return { prepared: { find, prove: proveFolder, reset: () => resetCommandSeen(seen), apply() {
			items[ticket.id] ??= { revision: ticket.revision, initialized: false };
			const current = items[ticket.id]!;
			current.revision = ticket.revision;
			current.commandDigest = digest;
			current.initialized = true;
		} } };
	},
	async resetIn(tx, id) { resetCommandSeen((await tx.doc(CheckSeen)).items[id]); },
	markFoundIn: (tx, team) => markOutsideText(tx, team.team, team.conversationId),
} satisfies WakeKind;

type CommandCard = {
	revision: number; teamId: string; lead: string; wakeupId: string; wakeupTitle: string;
	words: string; every: number; tell: WakeUp["tell"]; folder: string; spec: CommandSpec;
};
type CommandCardData = { card: CommandCard; shown: string; binding: string; target: number; draft?: { wake: WakeUp; from: TeamCaller } };
declare module "./needs.ts" {
	interface NeedKindTypes {
		commandCheck: { data: CommandCardData; answer: { revision: number; allow: boolean }; item: CommandCard };
	}
}
type CommandAnswer = Extract<NeedAnswer, { kind: "commandCheck" }>;
type DeviceCardProof = (tx: Tx, device: string, need: Readonly<{ id: string; projectId: string; conversationId: number } & CommandCard>, allow: boolean) => Promise<() => boolean>;
const commandAnswer = (a: Readonly<Record<string, unknown>>): a is CommandAnswer =>
	a.kind === "commandCheck" && typeof a.allow === "boolean" && typeof a.revision === "number" &&
	Number.isSafeInteger(a.revision) && a.revision >= 0 && Object.keys(a).length === 3;
const changedCheck = () => new WakeKindRefusal(noLongerFits);

function display(wake: Readonly<WakeUp>, { handle }: CommandBound): CommandCard {
	const { command, when, variables } = handle.spec;
	return { revision: wake.revision, teamId: wake.team, lead: handle.lead, wakeupId: wake.id, wakeupTitle: wake.title,
		words: wake.words, every: wake.every, tell: wake.tell, folder: handle.directory.realPath, spec: { command, when, variables: [...variables] } };
}

async function putCommandCardIn(tx: Tx, wake: Readonly<WakeUp>, target: WakeTarget, proposal?: { from: TeamCaller; conversationId: number; callId: string }): Promise<WakeCard> {
	const bound = await commandWakeKind.binding(tx, wake.spec, target);
	if (wake.lastBinding !== bound.digest) throw changedCheck();
	const card = display(wake, bound), shown = shownOf(wake), binding = bound.digest;
	// Initialize the bucket before putNeed reads it: LiveDoc copies an assigned object.
	(await needsIn(tx)).registeredItems ??= {};
	const need = await putNeed(tx, { kind: "commandCheck", projectId: target.projectId,
		conversationId: proposal?.conversationId ?? target.conversationId, callId: proposal?.callId ?? null,
		data: { card, shown, binding, target: target.conversationId,
			...(proposal === undefined ? {} : { draft: { wake: structuredClone(wake), from: proposal.from } }) } });
	return { id: need.id, projectId: need.projectId, team: card.teamId, wakeupId: card.wakeupId, lead: card.lead, revision: card.revision, shown, binding } satisfies WakeCard;
}

/** Preparation stays outside a save or claim commit. False can mean a repair: read again before making a fresh card. */
export async function prepareCommandCardVariables(lead: string, names: readonly string[]): Promise<boolean> {
	try { return names.length === 0 || await prepareVariableValues(lead, names) !== undefined; }
	catch { return false; }
}

// The standing reader can await several documents. Retain their relevant live bytes across those reads, not its copies.
async function standingProofIn(tx: Tx, projectId: string, target: number, lead: string, author: number, proposer?: string) {
	const checks: (() => boolean)[] = [];
	const retain = (read: () => unknown) => { const before = canonical(read()); checks.push(() => canonical(read()) === before); };
	const teams = await tx.doc(Teams);
	retain(() => [teams.preview, teams.projects[projectId]]);
	const projects = await tx.doc(Projects);
	retain(() => [projects.projects[projectId]]);
	const { conversations } = await tx.doc(Library);
	retain(() => [conversations[target], conversations[author]]);
	const { agents } = await tx.doc(Agents);
	retain(() => [agents[lead], proposer === undefined ? null : agents[proposer]]);
	return () => checks.every((holds) => holds());
}

/** Registered only at cutover, alongside the person's answer and projection routes. */
export function registerCommandCheckCards(deviceProof?: DeviceCardProof): void {
	defineNeedKind("commandCheck", { named: "a command check", check: commandAnswer, item: ({ card: {
		revision, teamId, lead, wakeupId, wakeupTitle, words, every, tell, folder, spec: { command, when, variables },
	} }) => ({ revision, teamId, lead, wakeupId, wakeupTitle, words, every, tell, folder, spec: { command, when, variables } }) });
	onPrepare("commandCheck", (need, answer, device) => {
		const { card } = need.data;
		if ((device !== undefined && deviceProof === undefined) || !commandAnswer(answer) || !answer.allow || answer.revision !== card.revision) return;
		return prepareCommandCardVariables(card.lead, card.spec.variables).then((ready) => ({ value: ready && canonical(need), async settle() {} }));
	});
	onAnswer("commandCheck", async (tx, need, answer, prepared) => {
		const device = deviceActedForIn(tx);
		const { card, shown, binding, target, draft } = need.data;
		if (answer.revision !== card.revision || (device !== undefined && deviceProof === undefined)) throw new Error(GONE);
		// The protected whole-card policy belongs to part 6. Its decision must remain live through our last read.
		const visible = device === undefined ? () => true : await deviceProof!(tx, device, {
			...card, id: need.id, projectId: need.projectId, conversationId: need.conversationId,
		}, answer.allow);
		const receipt: WakeCard = { id: need.id, projectId: need.projectId, team: card.teamId, wakeupId: card.wakeupId,
			lead: card.lead, revision: card.revision, shown, binding };
				if (draft && !answer.allow) {
			if (!visible()) throw new Error(GONE);
			return; // The draft has never been installed.
		}
		const doc = await tx.doc(Wakeups);
		const stillWaiting = (wake: WakeUp | undefined): wake is WakeUp => wake?.kind === "command" &&
			wake.on && wake.allowed === null && wake.asking === need.id && wake.revision === card.revision &&
			wake.team === card.teamId && wake.projectId === need.projectId && wake.lastBinding === binding && shownOf(wake) === shown;
		if (!answer.allow) {
			const wake = doc.items[card.wakeupId];
			if (!visible() || !stillWaiting(wake)) throw new Error(GONE);
			Object.assign(wake, { on: false, asking: null, nextRunAt: null, updatedAt: Date.now(), revision: wake.revision + 1, generation: wake.generation + 1 });
			return;
		}
		if (prepared !== canonical(need)) throw changedCheck();
		const stable = await standingProofIn(tx, need.projectId, target, card.lead, need.conversationId, draft?.from.agentId);
		const needs = await needsIn(tx);
		if (draft) {
			await proposalTargetIn(tx, draft.from, need.conversationId, card.teamId).catch(() => { throw changedCheck(); });
			if (Object.hasOwn(doc.items, card.wakeupId) || draft.wake.id !== card.wakeupId || draft.wake.on || draft.wake.allowed !== null) throw new Error(GONE);
			// The staged row is invisible outside this commit, which rolls back if the exact card cannot allow it.
			doc.items[card.wakeupId] = { ...draft.wake, on: true, asking: need.id, createdBy: { kind: "proposal", need: need.id } };
		}
		const allowed = await allowWakeup(tx, card.wakeupId, receipt, answer.revision, (bound, live) => {
			const wake = doc.items[card.wakeupId];
			if (!visible() || !stable() || needs.registeredItems?.[need.id] !== undefined || live.conversationId !== target || !stillWaiting(wake) ||
				proveFolder(bound) !== undefined || canonical(display(wake, bound as CommandBound)) !== canonical(card)) return false;
			const { variableRevisions } = (bound as CommandBound).handle;
			const current = card.spec.variables.length ? variableRevisionsNow(card.lead, card.spec.variables) : noRevisions;
			return current !== undefined && variableRevisions.every(({ name, revision }) => current.get(name) === revision);
		});
		if (!allowed) throw changedCheck();
	});
}

async function proposalTargetIn(tx: Tx, from: TeamCaller, conversationId: number, team: string): Promise<WakeTarget> {
	const caller = await checkTeamCallerIn(tx, conversationId, "propose");
	const row = await storedTeamIn(tx, team);
	if (canonical(caller) !== canonical(from) || team === caller.projectId || row?.projectId !== caller.projectId ||
		(team !== caller.team && row.above !== caller.team)) throw changedCheck();
	const target = await wakeSiteIn(tx, { projectId: caller.projectId, team });
	if (!target) throw changedCheck();
	return target;
}

/** For the wake-up proposal dispatcher, not installed here. The reserved id lives only on the inert card until Allow. */
export const commandCheckProposalRules: TeamProposalRules = {
	async run(from, args, { api, context, conversationId, callId }) {
		const proposal = args.proposal as Record<string, unknown> | undefined;
		const team = proposal?.teamId, raw = proposal?.wakeup as Record<string, unknown> | undefined;
		if (proposal?.kind !== "wakeup" || typeof team !== "string" || Object.keys(proposal).length !== 3 ||
			!raw || raw.kind !== "command" || Object.keys(raw).some((key) => !["title", "words", "kind", "spec", "every", "tell", "on"].includes(key)) ||
			typeof raw.on !== "boolean") throw changedCheck();
		const draft = { ...raw, projectId: from.projectId, team, on: false } as WakeDraft;
		const targetIn = (tx: Tx) => proposalTargetIn(tx, from, conversationId, team);
		const { target, spec } = await api.commit(async (tx) => {
			const target = await targetIn(tx);
			return { target, spec: await commandSpecIn(tx, draft.spec, target) };
		}, context);
		if (!await prepareCommandCardVariables(target.lead, spec.variables)) throw changedCheck();
		const id = await api.commit(async (tx) => {
			const stable = await standingProofIn(tx, target.projectId, target.conversationId, target.lead, conversationId, from.agentId);
			if (canonical(await targetIn(tx)) !== canonical(target)) throw changedCheck();
			const earlier = Object.values((await needsIn(tx)).registeredItems ?? {}).find((need) => need.callId === callId && need.conversationId === conversationId);
			if (earlier !== undefined) {
				if (earlier.kind !== "commandCheck" || earlier.data.card.teamId !== team || earlier.data.shown !== shownOf(draft) || earlier.data.target !== target.conversationId) throw changedCheck();
				return earlier.id;
			}
			const { items } = await tx.doc(Wakeups);
			const { wakeup } = await saveWakeupIn(tx, draft);
			const card = await putCommandCardIn(tx, wakeup, target, { from, conversationId, callId });
			if (!stable() || items[wakeup.id]?.revision !== card.revision || shownOf(items[wakeup.id]!) !== card.shown) throw changedCheck();
			delete items[wakeup.id];
			return card.id;
		}, context);
		return { text: `Proposed wake-up: see card ${id}.` };
	},
};

/** Cutover calls this only with the rest of command checks' preview fences in place. */
export function registerCommandWakeKind(): void {
	defineWakeKind("command", commandWakeKind);
}
