
// Environment variables of an agent's own (issue #96), which the person sets in the agent's settings: a token for a
// command-line tool (GH_TOKEN), a host to talk to, the like. Every command the agent runs gets them: shell commands,
// background commands and its worktrees' set-up command. A sub-chat gets the variables of the agent it is a
// conversation of, never those of the agent that handed it the work.
//
// A value may be a secret, so values are kept in the Keychain, under the service the engine keeps sign-ins under, in
// one item per agent named `variables/owner/<identity>` (credentials.ts; below). Never in the database, a settings file or a
// backup: the agent's profile holds the names only, and whether each has a value. The app shows the names; a value can
// be set and replaced, never read back, as an API key is. Duplicating an agent copies the names without the values,
// so that a secret is never copied silently: the person sets them again for the copy. Deleting the agent removes its
// values from the Keychain.
//
// MCP servers do not get them. One server process serves every agent that uses it, so it cannot take one agent's
// variables. A server run as a program has variables of its own instead (mcp.ts, issue #273), kept the same way by
// `VariableValues`, in an item per server named `mcp-variables/<server id>`, and refused the same names.
//
// The engine sets some variables of commands itself, and a name that would undo or weaken one of them is refused,
// saying why (`refusal`).
//
// An agent of no project takes the id its name makes, so two agents can have the same id: one made after another was
// deleted, or one in each of two histories of the data (a backup restored, another copy of pi²) (#1756). So an agent's
// values are kept in an item named by a random identity minted for it alone (`VariableOwners`), from the first value it
// is given or copied, never by its id. An item named by the id alone, as engines before kept, is the agent's only as
// far as this database proves it (`legacyProof`); the rest is left as it is, and the person sets those values again.
// The identity, and the stamp that proves such an item, go in the commit that deletes the agent (`agentDeletingIn`); the
// items they named are removed after (`retired`). Both are bound to the incarnation of the agent they were recorded for
// (`bound`, `AgentProfile.incarnation`), so that an agent given the id by any other path (an engine before this, the
// starters made again once the list of agents is lost) takes neither, whatever its name or the time it was made.

import { createHash, randomUUID } from "node:crypto";
import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import { KeychainObjects } from "./credentials.ts";
import type { Engine, Feature } from "./features.ts";
import { addSecrets, forgetSecrets, knowSecrets } from "./secrets.ts";
import { type AgentProfile, type AgentVariable, Agents, agentOf as conversationAgent, type Meta } from "./state.ts";

/** At most this many variables an agent, or an MCP server. */
export const MAX_VARIABLES = 50;
/** At most this many bytes a value. */
export const MAX_VALUE_BYTES = 16 * 1024;
const MAX_NAME = 100;

/** The Keychain item an agent's values are kept in. */
export const variablesAccount = (agentId: string): string => `variables/${agentId}`;

/** Names the shell itself reads as it starts, which would change what it does with every command. */
const SHELL_OWN = new Set(["BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "PS4", "IFS", "CDPATH", "GLOBIGNORE", "POSIXLY_CORRECT"]);

/** Why `name` cannot be one of an agent's variables, or undefined if it can. */
export function refusal(name: string): string | undefined {
	if (name === "") return "Give the variable a name.";
	if (name.length > MAX_NAME) return `The name is too long: keep it under ${MAX_NAME} characters.`;
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return `“${name}” is not a name a shell can use: letters, digits and _ only, not starting with a digit.`;
	if (name === "PATH") return "PATH is not set here: pi² gives commands the PATH of your login shell, so change it in your shell's profile, and it counts from the next time pi² starts.";
	if (name.startsWith("PI2_")) return "Names that start with PI2_ are pi²'s own: it sets some of them for each command itself (PI2_SCRATCH, the conversation's scratch folder, and PI2_RUN, which it finds what a command started by), and keeps the rest out of what commands get.";
	if (SHELL_OWN.has(name) || name.startsWith("BASH_")) return `${name} is not allowed: bash reads it as it starts every command, so it would change what each command does, including commands the agent is allowed to run without asking.`;
	if (name.startsWith("DYLD_")) return `${name} would never arrive: macOS takes DYLD_ variables away from /bin/bash, which runs every command.`;
	return undefined;
}

/** The name a request gives, trimmed, or an error that says why it cannot be a variable's. */
export function variableName(name: unknown): string {
	if (typeof name !== "string") throw new Error("Give the variable a name.");
	const trimmed = name.trim();
	const refused = refusal(trimmed);
	if (refused !== undefined) throw new Error(refused);
	return trimmed;
}

/** The value a request gives, or an error that says why it cannot be one. */
export function variableValue(value: unknown): string {
	if (typeof value !== "string") throw new Error("The value must be text.");
	if (value.includes("\0")) throw new Error("The value cannot hold a NUL character, which no program can be given.");
	if (Buffer.byteLength(value) > MAX_VALUE_BYTES) throw new Error(`The value is too long: keep it under ${MAX_VALUE_BYTES / 1024} KB.`);
	return value;
}

/** `list` with `name` marked as having a value, added at the end if it is new. */
export const withValue = (list: readonly AgentVariable[], name: string): AgentVariable[] =>
	list.some((variable) => variable.name === name) ? list.map((variable) => (variable.name === name ? { name, set: true } : variable)) : [...list, { name, set: true }];

export type VariableObjects = Pick<KeychainObjects, "read" | "write" | "delete" | "exclusive">;

// Older engines read only string members and discard this member when rewriting the item.
const MARKER = "!pi2-variable-generation";
type Stamp = { generation: string | null; names: Record<string, { revision: string; set: boolean }> };
const VariableRevisions = defineDoc<{ agents: Record<string, Stamp> }>({
	kind: "pi2.variableRevisions", scope: "session", version: 1, initial: () => ({ agents: {} }), checkpointWhen: () => true,
});
type SelectedValue = Readonly<{ revision: string; value: string | undefined }>;
// The agent a change was asked for, by the incarnation its profile held then (#1756), which `bindIn` may carry on.
type Expected = { incarnation: string | undefined };
// An incarnation `bindIn` gave a profile in its commit, from the one it held.
type Rebinding = [string | undefined, string] | undefined;
const own = <T>(record: Record<string, T> | undefined, key: string): T | undefined =>
	record && Object.hasOwn(record, key) ? record[key] : undefined;
const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

// Each agent's own identity, by its id, the name of its item (`ownerAccount`). Retired in its delete's commit. Never sent, logged
// or put in a profile: the profile's wire shape stays names and `set` alone.
// `retired`: items no agent reads any more, to remove, each under a token of its own, since the id may be given to a new
// agent before its item goes: an identity retired with its agent, or one a move recorded before writing its item and
// never took up (`owner`); or the stamp that proved the item named by the id (`stamp`), which is removed only if it
// proves all of it (`provenWhole`). A record goes only once its item has: one a failure or a stop leaves, the next start
// removes. Private as the identities are.
// `bound`: by id, the incarnation (`AgentProfile.incarnation`) the identity and the stamp of the id were recorded for. They
// are the agent's only while its profile holds that incarnation (`ofIncarnation`): another agent given the id (after a
// delete by an engine before this, or a list of agents lost and its starters made again) holds another, or none, and is
// given nothing of them, whatever its name or the time it was made. `left`: what was recorded for an incarnation that
// cannot be shown to be gone, or for none, set aside as another agent of the id took it: used by no agent, never removed.
type Retired = { id: string; owner?: string; stamp?: Stamp };
type Owners = { agents: Record<string, string>; retired?: Record<string, Retired>; bound?: Record<string, string>; left?: Record<string, Retired> };
const VariableOwners = defineDoc<Owners>({
	kind: "pi2.variableOwners", scope: "session", version: 1, initial: () => ({ agents: {} }), checkpointWhen: () => true,
});
const ownerAccount = (owner: string): string => `variables/owner/${owner}`;

/**
 * Whether what is recorded of an id for incarnation `bound` is `agent`'s: the incarnation its profile holds. A profile with
 * none, as an engine before this made it, takes only a stamp recorded for none; an identity is always recorded for one.
 */
const ofIncarnation = (agent: AgentProfile | undefined, bound: string | undefined): boolean =>
	agent !== undefined && (agent.incarnation === undefined ? bound === undefined : uuid(agent.incarnation) && bound === agent.incarnation);

/** What of the id's identity and stamp is `agent`'s, from documents read together. */
function recorded(agent: AgentProfile | undefined, owners: Owners | undefined, stamps: Record<string, Stamp> | undefined, id: string) {
	const bound = own(owners?.bound, id);
	if (!ofIncarnation(agent, bound)) return { agent };
	const owner = own(owners?.agents, id);
	return { agent, owner: uuid(bound) && uuid(owner) ? owner : undefined, stamp: own(stamps, id) };
}

/** In `tx`, reading no document that is not there: what of the id is its agent's. */
async function recordedIn(tx: Tx, id: string, stamps = true) {
	const agent = own((await tx.existingDoc(Agents))?.agents, id);
	return recorded(agent, await tx.existingDoc(VariableOwners), stamps ? (await tx.existingDoc(VariableRevisions))?.agents : undefined, id);
}

// What a copy carrying over queued (carryover.ts, `carry.secrets`) must still be copying from, and to, when its values are
// copied (#1756). A template's id is the one its name makes, so the agent a copy was made from can be deleted, and another
// given its id, before the queue runs; and the copy's own id is a slug a new agent's name can make too, so the copy can be
// deleted and another agent given its id. Recorded by the copy's id in the commit that queues it: the source's identity,
// or, for values in an item named by its id that its stamp proves, each name's revision then; and `recipient`, the private
// incarnation the copy is given in that same commit, which no other agent holds. The copy is taken only by the agent that
// still holds it, checked before anything of the source is read and in every commit that writes for it, and the record
// goes in the commit that deletes the copy (`agentDeletingIn`). Private as the identities are: never sent, logged,
// reported or put in a profile but the copy's own incarnation. A copy queued without one, or with a recipient that is
// missing, damaged or another's (by an engine before this), takes nothing: its names stay unset, for the person to set.
type CopySource = ({ from: string; owner: string } | { from: string; revisions: Record<string, string> }) & { recipient?: string };
const CopySources = defineDoc<{ copies: Record<string, CopySource> }>({
	kind: "pi2.variableCopySources", scope: "session", version: 1, initial: () => ({ copies: {} }), checkpointWhen: () => true,
});

/**
 * In the commit that queues a copy of `names` from agent `from` to agent `to`: what `copyAgentValues` checks `from` still
 * is when it reads them, and `to` when it writes them. Reads no value and no Keychain item. A name the source cannot be
 * shown to have a value for, by its identity or its stamp, is never copied. `to` is given a private incarnation of its own
 * here, unless it holds one already that no other agent does, and the copy is bound to it: never to an id, a name or a time.
 */
export async function bindCopySource(tx: Tx, from: string, to: string, names: readonly string[]): Promise<void> {
	const copies = (await tx.doc(CopySources)).copies;
	if (Object.hasOwn(copies, to)) delete copies[to];
	const agents = (await tx.doc(Agents)).agents, recipient = own(agents, to);
	// No copy to bind, or one of itself: nothing is recorded, so the queue takes nothing.
	if (recipient === undefined || to === from) return;
	if (!uuid(recipient.incarnation) || Object.values(agents).some((other) => other.id !== to && other.incarnation === recipient.incarnation)) {
		recipient.incarnation = randomUUID();
	}
	const { agent, owner, stamp } = await recordedIn(tx, from, running?.hasRevisionDocument() === true);
	let source: CopySource = { from, revisions: {} };
	if (owner !== undefined) source = { from, owner };
	else {
		const list = agent?.variables ?? [];
		if (uuid(stamp?.generation)) source = { from, revisions: Object.fromEntries(names.flatMap((name) => {
			const entry = own(stamp?.names, name);
			return entry?.set === true && uuid(entry.revision) && list.some((each) => each.name === name && each.set) ? [[name, entry.revision]] : [];
		})) };
	}
	copies[to] = { ...source, recipient: recipient.incarnation! };
}

/** In the commit that takes queued copies off the list, done or given up: what each was bound to goes with it. */
export async function forgetCopySources(tx: Tx, copies: readonly string[]): Promise<void> {
	if (copies.length === 0) return;
	const doc = await tx.doc(CopySources);
	for (const id of copies) if (Object.hasOwn(doc.copies, id)) delete doc.copies[id];
}

type Item = { values: Record<string, string>; generation: string | undefined };

/**
 * The owner's decision (#1756): an item named by an agent's id alone is the agent's only as far as this database proves
 * it. The stamp it holds for the id must name the generation sealed in the item, and then each name whose mark in the
 * profile is the stamp's, and whose value the item has if it is set, is proven. Neither a missing marker nor a deletion
 * not recorded says anything: two histories can each have made an agent of the same id. Undefined: the item is not
 * proven at all. What is not proven is shown as not set, and its value is never given, copied, stamped, rewritten, moved
 * or removed: the person sets it again, into the agent's own item. Nothing is repaired into proof.
 */
function legacyProof(stamp: Stamp | undefined, item: Item, list: readonly AgentVariable[]): ReadonlySet<string> | undefined {
	if (!uuid(stamp?.generation) || item.generation !== stamp.generation) return undefined;
	return new Set(list.filter(({ name, set }) => {
		const entry = own(stamp.names, name);
		return entry?.set === set && uuid(entry.revision) && (!set || Object.hasOwn(item.values, name));
	}).map(({ name }) => name));
}

/**
 * Whether an item named by an id holds nothing `proven` does not prove: every value in it is of a name `list` marks set
 * and `proven` has, and every name marked set is proven. Only such an item is the agent's to remove, once moved from or
 * with the agent; none is changed where it is, and one proven in part may hold another history's values, and is left as it is.
 */
function whole(item: Item, proven: ReadonlySet<string>, list: readonly AgentVariable[]): boolean {
	const set = new Set(list.filter((each) => each.set).map((each) => each.name));
	return [...set].every((name) => proven.has(name)) && Object.keys(item.values).every((name) => set.has(name) && proven.has(name));
}

/** The names a stamp marks set, as the profile it was made with marked them: what it proves of an agent deleted since. */
const stampedList = (stamp: Stamp): AgentVariable[] =>
	Object.entries(stamp.names).filter(([, entry]) => entry?.set === true).map(([name]) => ({ name, set: true }));

/** An error's message without the name of an agent's own item, which holds its identity. */
const unnamed = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/variables\/owner\/[0-9a-f-]+/g, "its Keychain item");

// This seal stays in the item, not in the revision document or binding. It detects edits leaving the generation intact.
const seal = (generation: string, values: Record<string, string>) =>
	createHash("sha256").update(JSON.stringify([generation, Object.keys(values).sort().map((name) => [name, values[name]])])).digest("hex");

function revisions(stamp: Stamp | undefined, list: readonly AgentVariable[] | undefined, names: readonly string[]): ReadonlyMap<string, string> | undefined {
	if (!list) return undefined;
	if (names.length === 0) return new Map();
	if (!uuid(stamp?.generation)) return undefined;
	const selected = new Map<string, string>();
	for (const name of names) {
		const variable = list.find((each) => each.name === name), entry = own(stamp?.names, name);
		if (!variable || entry?.set !== variable.set || !uuid(entry?.revision)) return undefined;
		selected.set(name, entry.revision);
	}
	return selected;
}

/** Private transaction read for binding. This never consults the Keychain or reads any value. */
export async function variableRevisionsIn(tx: Tx, agentId: string, names: readonly string[]): Promise<ReadonlyMap<string, string> | undefined> {
	const { agent, stamp } = await recordedIn(tx, agentId, names.length > 0 && running?.hasRevisionDocument() === true);
	return revisions(stamp, agent && (agent.variables ?? []), names);
}

/** Call outside a commit. A repair makes old revisions unusable; it never authorizes the new ones. */
export async function prepareVariableValues(agentId: string, names: readonly string[]): Promise<ReadonlyMap<string, SelectedValue> | undefined> {
	return running?.prepare(agentId, [...names]);
}

/** No I/O or await: launch uses this to compare with the already prepared revisions. */
export function variableRevisionsNow(agentId: string, names: readonly string[]): ReadonlyMap<string, string> | undefined {
	return running?.revisionsNow(agentId, names);
}

/**
 * The values of variables in the Keychain, one item to an owner (an agent, an MCP server) named by its account, each
 * read once and then kept in memory, so that what starts a command or a server does not ask the Keychain each time.
 * One change to an item at a time. What each item holds is looked for in what a phone is sent (secrets.ts), from the
 * moment it is read or given.
 */
export class VariableValues {
	readonly #keychain: VariableObjects;
	readonly #known = new Map<string, Record<string, string>>();

	constructor(keychain: VariableObjects = new KeychainObjects()) {
		this.#keychain = keychain;
	}

	/** `values` are what `account` holds now: kept, and looked for in what a phone is sent in place of what it held. */
	#keep(account: string, values: Record<string, string>): void {
		this.#known.set(account, values);
		knowSecrets(account, Object.values(values));
	}

	/** The values kept for `account`, none if there is no item. Throws if the Keychain cannot be read. */
	async read(account: string): Promise<Record<string, string>> {
		const cached = this.#known.get(account);
		if (cached !== undefined) return cached;
		return (await this.#load(account)).values;
	}

	async #load(account: string) {
		const stored = (await this.#keychain.read(account)) ?? {};
		const values = Object.fromEntries(Object.entries(stored)
			.filter((entry): entry is [string, string] => entry[0] !== MARKER && typeof entry[1] === "string"));
		this.#keep(account, values);
		return { values, marker: stored[MARKER], marked: Object.hasOwn(stored, MARKER) };
	}

	/**
	 * The marker and the values must come from the very same read, never from the command cache. `damaged` says a marker is
	 * there that does not seal these values, which is not the same as none, as an earlier pi² kept them: an MCP server's row
	 * from before there were stamps takes the latter for its own, and never the former (mcp.ts, #1747).
	 */
	async readItem(account: string): Promise<{ values: Record<string, string>; generation: string | undefined; damaged?: true }> {
		const { values, marker, marked } = await this.#load(account);
		const generation = Array.isArray(marker) && marker.length === 2 && uuid(marker[0]) && marker[1] === seal(marker[0], values) ? marker[0] : undefined;
		return { values, generation, ...(marked && generation === undefined ? { damaged: true as const } : {}) };
	}

	/** Used by the agent owner under its write gate, after the durable pending mark. */
	async writeStamped(account: string, values: Record<string, string>, generation: string, what: string): Promise<void> {
		addSecrets(account, Object.values(values));
		await this.#keychain.write(account, { ...values, [MARKER]: [generation, seal(generation, values)] }, what);
		this.#keep(account, values);
	}

	/** Set or replace one value. */
	set(account: string, name: string, value: string): Promise<void> {
		// Looked for from now, before the Keychain has it: it is a secret whether or not it is kept.
		addSecrets(account, [value]);
		return this.#keychain.exclusive(account, async () => {
			this.#known.delete(account);
			const next = { ...(await this.read(account)), [name]: value };
			await this.#keychain.write(account, next, "the value");
			this.#keep(account, next);
		});
	}

	/**
	 * Set one value only while none is kept for it, so a value set meanwhile is never overwritten. Answers whether `value` is
	 * what is kept now: set here, or found already (by a copy cut off before it marked the profile).
	 */
	setUnlessSet(account: string, name: string, value: string): Promise<boolean> {
		return this.#keychain.exclusive(account, async () => {
			this.#known.delete(account);
			const kept = await this.read(account);
			if (Object.hasOwn(kept, name)) return kept[name] === value;
			const next = { ...kept, [name]: value };
			addSecrets(account, [value]);
			await this.#keychain.write(account, next, "the value");
			this.#keep(account, next);
			return true;
		});
	}

	/** Remove one value, and the item with the last one. */
	remove(account: string, name: string): Promise<void> {
		return this.#keychain.exclusive(account, async () => {
			this.#known.delete(account);
			const values = { ...(await this.read(account)) };
			if (!Object.hasOwn(values, name)) return;
			delete values[name];
			if (Object.keys(values).length === 0) await this.#keychain.delete(account);
			else await this.#keychain.write(account, values, "the change");
			this.#keep(account, values);
		});
	}

	/** Remove every value kept for `account`. Nothing kept is not an error. */
	forget(account: string): Promise<void> {
		return this.#keychain.exclusive(account, async () => {
			this.#known.delete(account);
			await this.#keychain.delete(account);
			forgetSecrets(account);
		});
	}
}

/**
 * The agent a command's conversation runs as, as the command asked for its values, is not the one they were read for, or
 * is gone, or its records would not hold still while they were read (#1756). Nothing is given, and the command is not run.
 */
class Changed extends Error {}

let running:
	| {
			values(conversation: number, agent: AgentProfile): Promise<Record<string, string>>;
			meta(id: number): Meta | undefined;
			agents(): Record<string, AgentProfile>;
			copy(from: string, to: string, names: readonly string[]): Promise<boolean>;
			prepare(agentId: string, names: readonly string[]): Promise<ReadonlyMap<string, SelectedValue> | undefined>;
			revisionsNow(agentId: string, names: readonly string[]): ReadonlyMap<string, string> | undefined;
			hasRevisionDocument(): boolean;
	  }
	| undefined;

/**
 * Copy the values of `names` from agent `from` to agent `to`, for a copy carrying over made (carryover.ts, docs/projects.md
 * 9.5). Each is copied only while `to` still has that variable and no value for it, so a value the person set since is
 * never overwritten and a variable they removed is not brought back; one `from` no longer has a value for is left. The
 * value goes into the Keychain before the profile says there is one, as `variables.set` does. Throws when the Keychain
 * cannot be read or written, having copied what it could.
 *
 * Only from the agent the copy was made from, and only to the copy it was queued for (#1756), as `bindCopySource` recorded
 * them when the copy was queued, checked on the source's gate with the read of its values: false, with nothing read or
 * copied, when none was recorded, or `from` or `to` is not that agent now (deleted, and another given its id), or the copy
 * is deleted or replaced while the values are read. That is final: the copy's names stay unset, for the person. A try that
 * fails as it writes keeps the record, and a later one copies to that same copy alone.
 */
export async function copyAgentValues(from: string, to: string, names: readonly string[]): Promise<boolean> {
	if (running === undefined) throw new Error("The variables feature is not running");
	try {
		return await running.copy(from, to, names);
	} catch (error) {
		// Its message is kept on the queue and shown: never with the name of an item, which holds an identity.
		throw new Error(unnamed(error));
	}
}

/**
 * What a command of conversation `id` adds to its environment: the variables of the conversation's own agent that have
 * a value. Nothing for a conversation with no agent, or outside a running engine. Throws when the values cannot be read
 * from the Keychain, rather than run a command without what the person gave it, and when the agent the conversation runs
 * as is replaced by another of its id, gone, or another agent while they are read (#1756), rather than run it with values
 * that may not be its own.
 *
 * `as`: the agent the command was taken from, for a command chosen before an await, as a worktree's set-up command is
 * (worktrees.ts). Its values alone, and only while the conversation still runs as that agent, by its incarnation or one
 * this engine's binding gave it since; otherwise it throws as above, with no variables to give too, rather than give the
 * command another agent's values or run it for an agent that is gone.
 */
export async function agentVariables(id: number, as?: AgentProfile): Promise<Record<string, string>> {
	if (running === undefined) return {};
	const agent = as ?? conversationAgent(running.meta(id), running.agents());
	if (agent === undefined || (as === undefined && !(agent.variables ?? []).some((variable) => variable.set))) return {};
	try {
		return await running.values(id, agent);
	} catch (error) {
		if (error instanceof Changed) throw new Error(`${agent.name} changed or was replaced while the variables you gave it were read, so the command was not run, rather than run with values that may not be its own. Run it again.`);
		throw new Error(`The variables you gave ${agent.name} could not be read from the Keychain, so the command was not run: ${unnamed(error)}`);
	}
}

/** `values`: where the values are kept, the Keychain but in a test's stand-in. */
export const variables = (host: Parameters<Feature>[0], engine: Engine, values = new VariableValues()): ReturnType<Feature> => {
	const context = () => engine.context();
	const stored = async (id: string) => own((await engine.harness().snapshot(Agents, context()))?.agents, id);
	// Snapshots, not tx.doc, which would make a document only to read it. What of the id is the agent's now (`recorded`).
	const records = async (id: string) => recorded(await stored(id), await engine.harness().snapshot(VariableOwners, context()),
		(await engine.harness().snapshot(VariableRevisions, context()))?.agents, id);
	const ownerOf = async (id: string) => (await records(id)).owner;
	const stampOf = async (id: string) => (await records(id)).stamp;
	// The incarnation each of this engine's own commits gave an id (`bindIn`), by the one it held before: a request that saw
	// that one is still for the same agent. Forgotten once the agent is deleted.
	const rebound = new Map<string, Map<string | undefined, string>>();
	/**
	 * Whether `agent` is the one `expected` was taken from (a request, or a step on the gate), as `bindIn` has carried its
	 * incarnation since, which `expected` then follows. Another agent given the id (deleted, and made again, at the very same
	 * time and with the same name too) holds another incarnation, and is not: nothing else, such as a name or a time, says so.
	 */
	const sameAgent = (id: string, expected: Expected, agent: AgentProfile | undefined): agent is AgentProfile => {
		if (agent === undefined || !carried(id, expected.incarnation, agent.incarnation)) return false;
		expected.incarnation = agent.incarnation;
		return true;
	};
	/** Whether incarnation `to` of the id is `from`, or one this engine's own binding gave it since. */
	const carried = (id: string, from: string | undefined, to: string | undefined): boolean => {
		const steps = rebound.get(id);
		let at = from;
		for (let n = 0; at !== to && steps?.has(at) === true && n < steps.size; n++) at = steps.get(at);
		return at === to;
	};
	/** In a commit for `expected`: its agent's profile, or an error, changing nothing, once the agent of the id is another or gone. */
	const ensure = async (tx: Tx, id: string, expected: Expected): Promise<AgentProfile> => {
		const agent = own((await tx.doc(Agents)).agents, id);
		if (!sameAgent(id, expected, agent)) throw new Error(`Unknown agent: ${id}`);
		return agent;
	};
	/** Once a commit that bound `expected`'s agent is stored: the incarnation it gave it is that agent's. */
	const follow = (id: string, expected: Expected, moved: Rebinding): void => {
		if (moved === undefined) return;
		const steps = rebound.get(id) ?? new Map<string | undefined, string>();
		steps.set(moved[0], moved[1]);
		rebound.set(id, steps);
		expected.incarnation = moved[1];
	};
	/**
	 * What of the id is `expected`'s agent's, its profile among it, read again after the records so that none of them is
	 * another agent's given the id meanwhile; undefined if the agent of the id is another or gone.
	 */
	const mine = async (id: string, expected: Expected) => {
		const now = await records(id), agent = now.agent;
		return sameAgent(id, expected, agent) && sameAgent(id, expected, await stored(id)) ? { ...now, agent } : undefined;
	};
	// The stamp launch may use, with the incarnation of the profile it was proven for, as this engine holds it.
	const proof = new Map<string, { stamp: Stamp; incarnation: string | undefined }>();
	const locks = new Map<string, Promise<unknown>>();
	// Hold across both stores, not just the item write. Launch consults only the last verified, uninvalidated proof.
	async function gated<T>(id: string, fn: () => Promise<T>): Promise<T> {
		const next = (locks.get(id) ?? Promise.resolve()).catch(() => {}).then(fn);
		locks.set(id, next);
		try { return await next; } finally { if (locks.get(id) === next) locks.delete(id); }
	}
	/**
	 * Where the agent's values are: its own item, or the item named by its id as far as `legacyProof` proves it, read fresh
	 * with its marker; undefined when it has neither. The item named by the id is read only when a stamp could prove it.
	 */
	const where = async (id: string, list: readonly AgentVariable[], expected?: Expected):
		Promise<{ account: string; legacy?: undefined } | { account: string; legacy: { item: Item; proven: ReadonlySet<string> } } | undefined> => {
		await settle(id);
		const now = expected === undefined ? await records(id) : await mine(id, expected);
		if (now === undefined) throw new Error(`Unknown agent: ${id}`);
		return placed(id, list, now);
	};
	/** `where`, from the identity and stamp of the id already read as its agent's. */
	const placed = async (id: string, list: readonly AgentVariable[], { owner, stamp }: { owner?: string; stamp?: Stamp }) => {
		if (owner !== undefined) return { account: ownerAccount(owner) };
		if (!uuid(stamp?.generation)) return undefined;
		const account = variablesAccount(id), item = await values.readItem(account), proven = legacyProof(stamp, item, list);
		return proven && { account, legacy: { item, proven } };
	};
	/** The values of `list`'s set names the agent may be given, from where they are (`where`), read. */
	const readAt = async (list: readonly AgentVariable[], at: Awaited<ReturnType<typeof where>>): Promise<Record<string, string>> => {
		if (at === undefined) return {};
		const kept = at.legacy ? at.legacy.item.values : await values.read(at.account);
		return Object.fromEntries(list.flatMap(({ name, set }) => {
			const value = set && (!at.legacy || at.legacy.proven.has(name)) ? own(kept, name) : undefined;
			return value === undefined ? [] : [[name, value]];
		}));
	};
	/** The values of `list`'s set names the agent may be given. */
	const usable = async (id: string, list: readonly AgentVariable[], expected?: Expected): Promise<Record<string, string>> => {
		if (!list.some((each) => each.set)) return {};
		return readAt(list, await where(id, list, expected));
	};
	/**
	 * What a command of `conversation` is given (#1756): the values of `agent`, the agent it runs as by this engine's profiles
	 * as the command asked, and of no other. The agent's profile, identity and stamp are read as one agent's before its values
	 * are, and again after, with the agent the conversation runs as: another agent given the id meanwhile (made with the same
	 * name at the very same time, with the same names and marks too, and so told apart by its incarnation alone), none, or the
	 * conversation run as another agent, and nothing is given (`Changed`). The names and marks are the profile's as stored,
	 * never a copy this engine holds that may be behind it. The same agent's own records changed meanwhile (a value set or
	 * removed, its values moved to an item of its own, a stamp, an incarnation its binding gave it) are read again, a few times
	 * at most.
	 */
	const forCommand = async (conversation: number, agent: AgentProfile): Promise<Record<string, string>> => {
		const id = agent.id, expected: Expected = { incarnation: agent.incarnation };
		// Still the agent the conversation runs as: its id, with the incarnation read, or one this engine's binding gave it.
		const runsAsIt = () => {
			const now = conversationAgent(host.meta(conversation as never), engine.agents());
			return now !== undefined && now.id === id && (carried(id, now.incarnation, expected.incarnation) || carried(id, expected.incarnation, now.incarnation));
		};
		const held = (now: NonNullable<Awaited<ReturnType<typeof mine>>>) => JSON.stringify([now.owner ?? null, now.stamp ?? null, now.agent.variables ?? []]);
		for (let attempt = 0; attempt < 3; attempt++) {
			if (!runsAsIt()) throw new Changed();
			await settle(id);
			const before = await mine(id, expected);
			if (before === undefined || !runsAsIt()) throw new Changed();
			const list = before.agent.variables ?? [];
			const given = list.some((each) => each.set) ? await readAt(list, await placed(id, list, before)) : {};
			const after = await mine(id, expected);
			if (after === undefined || !runsAsIt()) throw new Changed();
			if (held(after) === held(before)) return given;
		}
		throw new Changed();
	};
	// tx.doc would create a document that did not exist. Cold startup reads metadata only.
	let hasRevisionDocument = false;
	/**
	 * In a commit that records an identity or a stamp for agent `id`, first: what is recorded of the id becomes this
	 * profile's. Recorded for another incarnation, or an identity for none, it is set aside in `left`, used by no agent and
	 * never removed; a stamp recorded for none, of a profile that has never had an incarnation, is the one an engine before
	 * this kept for it, and stays. A profile with none is given one, as is one that carries another agent's (which no copy
	 * takes since carrying over leaves its template's out, carryover.ts). Only for an agent that exists now: anything put
	 * for one deleted meanwhile would outlive it.
	 */
	const bindIn = async (tx: Tx, id: string): Promise<Rebinding> => {
		const agents = (await tx.doc(Agents)).agents, agent = own(agents, id);
		if (agent === undefined) throw new Error(`Unknown agent: ${id}`);
		const owners = await tx.doc(VariableOwners), bound = own(owners.bound, id);
		if (uuid(bound) && ofIncarnation(agent, bound)) return undefined;
		const was = agent.incarnation;
		const owner = own(owners.agents, id), stamps = await tx.existingDoc(VariableRevisions);
		const stamp = agent.incarnation === undefined && bound === undefined ? undefined : own(stamps?.agents, id);
		if (owner !== undefined || stamp !== undefined) {
			owners.left ??= {};
			owners.left[randomUUID()] = { id, ...(owner === undefined ? {} : { owner }), ...(stamp === undefined ? {} : { stamp: JSON.parse(JSON.stringify(stamp)) as Stamp }) };
			if (owner !== undefined) delete owners.agents[id];
			if (stamp !== undefined) delete stamps!.agents[id];
		}
		const shared = Object.values(agents).some((other) => other.id !== id && other.incarnation === agent.incarnation);
		if (!uuid(agent.incarnation) || shared) agent.incarnation = randomUUID();
		owners.bound ??= {};
		owners.bound[id] = agent.incarnation!;
		return agent.incarnation === was ? undefined : [was, agent.incarnation!];
	};
	/** Only for `expected`'s agent: refused, changing nothing, once another agent has its id. */
	const putStamp = async (id: string, stamp: Stamp, expected: Expected) => {
		let moved: Rebinding;
		await engine.harness().commit(async (tx) => {
			await ensure(tx, id, expected);
			moved = await bindIn(tx, id);
			(await tx.doc(VariableRevisions)).agents[id] = stamp;
		}, context());
		follow(id, expected, moved);
		hasRevisionDocument = true;
	};

	/** Change the profile of `expected`'s agent, never of another given its id, and publish any new stamp in one commit. */
	const edit = async (agentId: string, expected: Expected, change: (list: AgentVariable[]) => AgentVariable[], stamp?: (list: AgentVariable[]) => Stamp) => {
		let moved: Rebinding;
		await engine.harness().commit(async (tx) => {
			moved = undefined;
			const agent = await ensure(tx, agentId, expected);
			const list = change(JSON.parse(JSON.stringify(agent.variables ?? [])));
			if (stamp) {
				moved = await bindIn(tx, agentId);
				(await tx.doc(VariableRevisions)).agents[agentId] = stamp(list);
			}
			agent.variables = list;
		}, context());
		follow(agentId, expected, moved);
	};
	/**
	 * A new identity for an agent with no item of its own, recorded before its item is written, with the pending mark when
	 * the id is stamped. Only for an agent that exists now: one deleted after has its identity retired by its delete's commit.
	 */
	const mint = async (id: string, pending: boolean, expected: Expected): Promise<string> => {
		const owner = randomUUID();
		let moved: Rebinding;
		await engine.harness().commit(async (tx) => {
			await ensure(tx, id, expected);
			moved = await bindIn(tx, id);
			(await tx.doc(VariableOwners)).agents[id] = owner;
			if (pending) (await tx.doc(VariableRevisions)).agents[id] = { generation: null, names: {} };
		}, context());
		follow(id, expected, moved);
		if (pending) hasRevisionDocument = true;
		return ownerAccount(owner);
	};
	/**
	 * In commit `tx`: the identity, the stamp and the incarnation recorded for `id` are taken off it, so that no later agent
	 * of the id uses, copies, changes or removes what they named. What is `agent`'s, the agent of the id this commit deletes,
	 * is recorded in `retired`, for its items to go after. Anything else (with no `agent`, all of it: a list of agents may
	 * have been lost, so nothing proves its agent gone) is set aside in `left`, never removed. Reads and writes through `tx`
	 * alone, creating no document that is not there unless it records something.
	 */
	const retireIn = async (tx: Tx, id: string, agent?: AgentProfile): Promise<void> => {
		const owners = await tx.existingDoc(VariableOwners), stamps = await tx.existingDoc(VariableRevisions);
		const bound = own(owners?.bound, id), owner = own(owners?.agents, id), stamp = own(stamps?.agents, id);
		if (bound !== undefined) delete owners!.bound![id];
		if (owner !== undefined) delete owners!.agents[id];
		if (stamp !== undefined) delete stamps!.agents[id];
		const its = ofIncarnation(agent, bound), ownerIts = its && uuid(bound) && uuid(owner);
		const retire: Retired = { id }, left: Retired = { id };
		if (ownerIts) retire.owner = owner;
		else if (owner !== undefined) left.owner = owner;
		if (stamp !== undefined) {
			const copy = JSON.parse(JSON.stringify(stamp)) as Stamp;
			// A stamp proves the item named by the id only while the agent has no item of its own.
			if (!its) left.stamp = copy;
			else if (!ownerIts && uuid(stamp.generation)) retire.stamp = copy;
		}
		for (const [into, item] of [["retired", retire], ["left", left]] as const) {
			if (item.owner === undefined && item.stamp === undefined) continue;
			const doc = owners ?? await tx.doc(VariableOwners);
			// Through the draft: what `??=` answers is the object given, which the draft has copied.
			doc[into] ??= {};
			doc[into]![randomUUID()] = item;
		}
	};
	/**
	 * Set aside what is kept for each agent that is not there (`only`, or every one), its delete's commit having missed it:
	 * an engine before this, or a list of agents lost and its starters made again. Never removed: nothing shows which. A list
	 * of agents that is missing or empty is left as it is.
	 */
	const retireGone = (only?: string) => engine.harness().commit(async (tx) => {
		const agents = (await tx.existingDoc(Agents))?.agents;
		if (agents === undefined || Object.keys(agents).length === 0) return;
		const owners = await tx.existingDoc(VariableOwners);
		const ids = new Set([...Object.keys(owners?.agents ?? {}), ...Object.keys(owners?.bound ?? {}), ...Object.keys((await tx.existingDoc(VariableRevisions))?.agents ?? {})]);
		for (const id of ids) if ((only === undefined || id === only) && own(agents, id) === undefined) await retireIn(tx, id);
	}, context());
	// Ids whose agent was gone at start with an identity or a stamp left that the start could not retire, by what each held
	// then. Neither is used, for any agent given the id since (a copy carrying over made too, which asks no hook), until a
	// later try retires them: `where` and a copy try first, and fail closed.
	const unretired = new Map<string, string>();
	const leftOf = (owners: Owners | undefined, stamps: Record<string, unknown> | undefined, id: string) =>
		JSON.stringify([own(owners?.agents, id) ?? null, own(stamps, id) ?? null, own(owners?.bound, id) ?? null]);
	const settle = async (only?: string): Promise<void> => {
		if (only === undefined ? unretired.size === 0 : !unretired.has(only)) return;
		await engine.harness().commit(async (tx) => {
			const owners = await tx.existingDoc(VariableOwners), stamps = (await tx.existingDoc(VariableRevisions))?.agents;
			// Only what was left then: anything else there now was retired, or written, by what came since.
			for (const [id, left] of unretired) if ((only === undefined || id === only) && leftOf(owners, stamps, id) === left) await retireIn(tx, id);
		}, context());
		if (only === undefined) unretired.clear();
		else unretired.delete(only);
	};
	const retiredNow = async () => Object.entries((await engine.harness().snapshot(VariableOwners, context()))?.retired ?? {});
	/**
	 * Remove a retired record's item, then the record if it is still that one. Call on the gate of its id; what it throws
	 * names no item. An identity an agent holds now is never removed, whatever a record says: a commit that took it up can
	 * be stored and still answer with an error (`move`). Of such an identity, only the record goes.
	 */
	const clear = async (token: string, item: Retired): Promise<void> => {
		const held = uuid(item.owner) && Object.values((await engine.harness().snapshot(VariableOwners, context()))?.agents ?? {}).includes(item.owner);
		try {
			if (uuid(item.owner) && !held) await values.forget(ownerAccount(item.owner));
			if (item.stamp !== undefined) {
				const account = await provenWhole(item.id, item.stamp);
				if (account !== undefined) await values.forget(account);
			}
		} catch (error) {
			throw new Error(`Its variables could not be removed from the Keychain, and are left there, used by no agent, to be removed when pi² next starts (${unnamed(error)}).`);
		}
		await engine.harness().commit(async (tx) => {
			const doc = await tx.existingDoc(VariableOwners);
			// A move taken up puts the record of the item it moved from under the same token: that one stays for its own clear.
			if (doc?.retired && JSON.stringify(own(doc.retired, token)) === JSON.stringify(item)) delete doc.retired[token];
		}, context());
	};

	/** The item named by `id` when `stamp` proves all of it (`whole`), read fresh: what a deletion of its agent may remove. */
	const provenWhole = async (id: string, stamp: Stamp | undefined): Promise<string | undefined> => {
		if (!uuid(stamp?.generation)) return undefined;
		const account = variablesAccount(id), item = await values.readItem(account), list = stampedList(stamp!), proven = legacyProof(stamp, item, list);
		return proven && whole(item, proven, list) ? account : undefined;
	};

	const minted = (generation: string, list: readonly AgentVariable[], before?: Stamp, changed?: string): Stamp => ({
		generation, names: Object.fromEntries(list.map(({ name, set }) => {
			const old = own(before?.names, name);
			return [name, { set, revision: name !== changed && old?.set === set && uuid(old.revision) ? old.revision : randomUUID() }];
		})),
	});

	// No item access is added for unstamped accounts. Owners of MCP variables never go through this path.
	// Only for `expected`'s agent, the one the change was asked for (#1756): another given its id since, before the change
	// reaches the gate or between any of its steps, is never given, bound to, cleared or changed by it. Each commit checks
	// it, and a write to the Keychain goes only to an item that was this agent's (its own, or one minted for it).
	const changeValue = (id: string, name: string, value: string | undefined, expected: Expected, copy = false): Promise<void> => gated(id, async () => {
		const change = (list: AgentVariable[]) => value === undefined ? list.filter((each) => each.name !== name)
			: copy ? list.map((each) => each.name === name ? { name, set: true } : each) : withValue(list, name);
		const now = await mine(id, expected);
		if (now === undefined) {
			if (copy) return; // A copy deleted since takes nothing, as before.
			throw new Error(`Unknown agent: ${id}`);
		}
		const { stamp } = now, list = now.agent.variables ?? [];
		if (copy) {
			const variable = list.find((each) => each.name === name);
			if (!variable || variable.set) return;
		}
		const at = await where(id, list, expected);
		// A set name this agent cannot show is its own is shown as not set, in the same commit: the person sets it again.
		const shown = (list: AgentVariable[]) => change(list.map((each) =>
			!each.set || each.name === name || (at !== undefined && (!at.legacy || at.legacy.proven.has(each.name))) ? each : { name: each.name, set: false }));
		// An item named by the id is never rewritten, proven whole or in part: what it proves moves to one of the agent's own.
		if (at?.legacy) return move(id, at.legacy, stamp!, list, name, value, shown, expected);
		let account = at?.account;
		if (account === undefined) {
			proof.delete(id);
			// It has no item of its own to remove from, and one its id names that is not proven stays as it is.
			if (value === undefined) return edit(id, expected, shown, stamp ? () => ({ generation: null, names: {} }) : undefined);
			account = await mint(id, stamp !== undefined, expected);
		}
		if (!stamp) {
			// Only an agent's own item is ever unstamped: one named by its id is proven by its stamp alone.
			if (value === undefined) { await edit(id, expected, shown); await values.remove(account, name); }
			else if (!copy) { await values.set(account, name, value); await edit(id, expected, shown); }
			else if (await values.setUnlessSet(account, name, value)) await edit(id, expected, shown);
			return;
		}
		proof.delete(id);
		const generation = randomUUID();
		let before: Stamp | undefined;
		try {
			const item = await values.readItem(account);
			if (item.generation !== undefined && item.generation === stamp.generation) before = stamp;
			if (copy && Object.hasOwn(item.values, name) && item.values[name] !== value) return;
			const next = value === undefined ? { ...item.values } : { ...item.values, [name]: value };
			if (value === undefined) delete next[name];
			await putStamp(id, { generation: null, names: {} }, expected);
			await values.writeStamped(account, next, generation, value === undefined ? "the change" : "the value");
		} catch (error) {
			// As before, a failed removal must not leave the value available to ordinary commands.
			if (value === undefined) await edit(id, expected, shown);
			throw error;
		}
		await edit(id, expected, shown, (list) => minted(generation, list, before, name));
	});

	/**
	 * A change to an agent whose values are in an item named by its id: what that item proves, with the change, goes into a
	 * new item of the agent's own, with the revisions it had, and the item named by the id is left exactly as it is, used by
	 * no agent from then. The agent stays on the old item, with the stamp that proves it, until the new one is written and
	 * taken up in one commit, so a failure or a stop at any point loses nothing proven: the new item, recorded as retired
	 * before it is written, goes. A removal that fails still takes the name off the profile, as below. What is stored
	 * decides, not what the commit answered: one stored that answers with an error has made the change, and the new item
	 * stays; when what is stored cannot be read, nothing is removed then, and the next start goes by it.
	 */
	const move = async (id: string, legacy: { item: Item; proven: ReadonlySet<string> }, stamp: Stamp, list: readonly AgentVariable[], name: string,
		value: string | undefined, shown: (list: AgentVariable[]) => AgentVariable[], expected: Expected): Promise<void> => {
		proof.delete(id);
		const kept = Object.fromEntries(list.flatMap(({ name: each, set }) =>
			set && legacy.proven.has(each) && Object.hasOwn(legacy.item.values, each) ? [[each, legacy.item.values[each]!]] : []));
		if (value === undefined) delete kept[name];
		const next = value === undefined ? kept : { ...kept, [name]: value };
		const owner = randomUUID(), account = ownerAccount(owner), generation = randomUUID(), token = randomUUID();
		await engine.harness().commit(async (tx) => {
			await ensure(tx, id, expected);
			const doc = await tx.doc(VariableOwners);
			doc.retired ??= {};
			doc.retired[token] = { id, owner };
		}, context());
		try {
			await values.writeStamped(account, next, generation, value === undefined ? "the change" : "the value");
			let moved: Rebinding;
			await engine.harness().commit(async (tx) => {
				// Still the agent the move began with: on the item named by its id, with the stamp that proved it, of its incarnation.
				await ensure(tx, id, expected);
				const now = await recordedIn(tx, id);
				if (now.agent === undefined || now.owner !== undefined || JSON.stringify(now.stamp) !== JSON.stringify(stamp)) throw new Error(`Unknown agent: ${id}`);
				moved = await bindIn(tx, id);
				const agent = own((await tx.doc(Agents)).agents, id)!, owners = await tx.doc(VariableOwners), stamps = (await tx.doc(VariableRevisions)).agents;
				owners.agents[id] = owner;
				// The item moved from goes in its place, as a deletion would take it: only if its stamp proves all of it.
				owners.retired ??= {};
				owners.retired[token] = { id, stamp: JSON.parse(JSON.stringify(stamp)) as Stamp };
				const list = shown(JSON.parse(JSON.stringify(agent.variables ?? [])));
				stamps[id] = minted(generation, list, stamp, name);
				agent.variables = list;
			}, context());
			follow(id, expected, moved);
		} catch (error) {
			const adopted = await ownerOf(id).then((now) => now === owner, () => undefined);
			if (adopted !== true) {
				if (adopted === false) try { await clear(token, { id, owner }); } catch (undo) {
					engine.log(`variables of agent ${id}: a change that failed left a copy of some values in the Keychain, used by no agent:`, unnamed(undo));
				}
				// Only for this agent: another given its id meanwhile keeps its names.
				if (value === undefined) await edit(id, expected, shown);
				throw error;
			}
		}
		hasRevisionDocument = true;
		try { await clear(token, { id, stamp }); } catch (error) {
			engine.log(`variables of agent ${id}: the item its values moved from could not be removed, and is left, used by no agent:`, unnamed(error));
		}
	};

	const prepare = (id: string, names: readonly string[]) => gated(id, async () => {
		if (names.length === 0) return await stored(id) ? new Map<string, SelectedValue>() : undefined;
		proof.delete(id);
		try {
			// The agent of the id as this step begins: what it reads, stamps or mints is that agent's alone (#1756).
			const expected: Expected = { incarnation: (await stored(id))?.incarnation };
			const now = await mine(id, expected);
			const list = now?.agent.variables;
			// As this engine holds the profile, as `revisionsNow` reads it, and only as it is the agent read (or was, before this
			// engine's own binding gave it its incarnation): a profile given another incarnation since takes nothing.
			const prove = (stamp: Stamp) => {
				const incarnation = own(engine.agents(), id)?.incarnation;
				if (!carried(id, incarnation, expected.incarnation)) return false;
				proof.set(id, { stamp, incarnation });
				return true;
			};
			if (!list || names.some((name) => !list.some((each) => each.name === name && refusal(name) === undefined))) return undefined;
			const stamp = now!.stamp, at = await where(id, list, expected);
			if (at?.legacy) {
				// Proven as far as it goes and never repaired: what it does not prove the person sets again.
				const { item, proven } = at.legacy;
				if (list.some(({ name, set }) => set && !proven.has(name)) || names.some((name) => !proven.has(name))) return undefined;
				const selected = revisions(stamp, list, names);
				if (!selected || !prove(stamp!)) return undefined;
				return new Map([...selected].map(([name, revision]) => [name, { revision, value: list.find((each) => each.name === name)!.set ? item.values[name] : undefined }]));
			}
			let account = at?.account;
			const item: Item = account === undefined ? { values: {}, generation: undefined } : await values.readItem(account);
			// An absent or damaged item can be stamped empty only when the profile expects no set values.
			if (list.some(({ name, set }) => set && !Object.hasOwn(item.values, name))) return undefined;
			const selected = stamp && item.generation === stamp.generation ? revisions(stamp, list, names) : undefined;
			if (!selected) {
				const next = minted(randomUUID(), list);
				if (account === undefined) account = await mint(id, true, expected);
				else await putStamp(id, { generation: null, names: {} }, expected);
				await values.writeStamped(account, item.values, next.generation!, "the change");
				await putStamp(id, next, expected);
				return undefined; // Repair is not verification of the previously allowed binding.
			}
			if (!prove(stamp!)) return undefined;
			return new Map([...selected].map(([name, revision]) => [name, { revision, value: list.find((each) => each.name === name)!.set ? item.values[name] : undefined }]));
		} catch { return undefined; }
	});

	const agentOf = (params: Record<string, unknown>): AgentProfile => {
		const id = params.agentId;
		const agent = typeof id === "string" ? engine.agents()[id] : undefined;
		if (agent === undefined) throw new Error(`Unknown agent: ${String(id)}`);
		return agent;
	};

	/**
	 * A profile that says a variable has a value the Keychain does not hold (a backup restored on another Mac or in
	 * another copy of pi², or an item removed by hand) is put right, so the settings do not show a value that is not there.
	 * So is one whose value is in an item named by its id that does not prove it (`legacyProof`): an upgrade from an
	 * engine before #1756 shows those as not set, for the person to set again. Its stamp is left, so that the names it
	 * does prove keep their revisions.
	 */
	const check = async () => {
		for (const agent of Object.values(engine.agents())) {
			if (!(agent.variables ?? []).some((variable) => variable.set)) continue;
			try {
				await gated(agent.id, async () => {
					// The agent of the id as this step begins: another given its id meanwhile keeps its marks.
					const first = await stored(agent.id), expected: Expected = { incarnation: first?.incarnation }, list = first?.variables;
					if (!list?.some((each) => each.set)) return;
					const at = await where(agent.id, list, expected);
					if (!at || at.legacy) {
						const proven = at?.legacy?.proven;
						if (list.every((each) => !each.set || proven?.has(each.name))) return;
						proof.delete(agent.id);
						await edit(agent.id, expected, (current) => current.map((each) => (each.set && !proven?.has(each.name) ? { name: each.name, set: false } : each)));
						engine.log(`variables of agent ${agent.id}: some could not be shown to be its own, and are shown as not set until they are set again`);
						return;
					}
					const kept = await values.read(at.account);
					if (list.every((variable) => !variable.set || Object.hasOwn(kept, variable.name))) return;
					proof.delete(agent.id);
					const stamp = await stampOf(agent.id);
					await edit(agent.id, expected, (current) => current.map((variable) => ({ ...variable, set: variable.set && Object.hasOwn(kept, variable.name) })),
						stamp ? () => ({ generation: null, names: {} }) : undefined);
					engine.log(`variables of agent ${agent.id}: some had no value in the Keychain, and are shown as not set`);
				});
			} catch (error) {
				engine.log(`variables of agent ${agent.id} could not be read from the Keychain:`, unnamed(error));
			}
		}
	};

	/**
	 * At start, before any request: what is kept for an agent that is gone is retired (an engine before this left it). Then
	 * the removal of every retired item is queued on the gate of its id, and not waited for: the engine starts without the
	 * Keychain, and what uses that id waits behind it, gated or refused (`revisionsNow`). What fails stays retired, used by
	 * no agent, for the next start.
	 * A list of agents that is missing or empty proves no agent gone. Should the retiring fail, nothing of those ids is used
	 * until it is done (`unretired`).
	 */
	const retireOrphans = async () => {
		const agents = (await engine.harness().snapshot(Agents, context()))?.agents;
		if (agents !== undefined && Object.keys(agents).length > 0) {
			const owners = await engine.harness().snapshot(VariableOwners, context());
			const stamps = (await engine.harness().snapshot(VariableRevisions, context()))?.agents ?? {};
			for (const id of new Set([...Object.keys(owners?.agents ?? {}), ...Object.keys(owners?.bound ?? {}), ...Object.keys(stamps)])) {
				if (own(agents, id) === undefined) unretired.set(id, leftOf(owners, stamps, id));
			}
		}
		await settle();
		for (const [token, item] of await retiredNow()) {
			gated(item.id, () => clear(token, item)).catch((error) => {
				engine.log(`variables of deleted agent ${item.id} could not be removed from the Keychain:`, unnamed(error));
			});
		}
	};

	running = {
		values: forCommand,
		meta: (id) => host.meta(id as never),
		agents: () => engine.agents(),
		prepare,
		hasRevisionDocument: () => hasRevisionDocument,
		revisionsNow: (id, names) => {
			if (names.length > 0 && (locks.has(id) || unretired.has(id))) return undefined;
			// Only for the incarnation it was proven for: another agent given the id since takes nothing of it.
			const agent = own(engine.agents(), id), proven = proof.get(id);
			return revisions(proven && agent?.incarnation === proven.incarnation ? proven.stamp : undefined, agent && (agent.variables ?? []), names);
		},
		copy: async (from, to, names) => {
			// The copy as it was queued, by the incarnation recorded for it then (#1756): never another agent given its id since.
			const target: Expected = { incarnation: undefined };
			let queued = "";
			const stillQueued = async () => {
				const bound = own((await engine.harness().snapshot(CopySources, context()))?.copies, to);
				return queued !== "" && bound !== undefined && JSON.stringify(bound) === queued && sameAgent(to, target, await stored(to));
			};
			// Only what the source's profile, as stored now, says has a value: its account may hold values a deleted agent of
			// the same id left there (its clean-up failed), which are no one's to copy (#1462).
			// On the source's gate, so that where its values are is read with its profile; and only what it may be given.
			const source = await gated(from, async () => {
				await settle(from);
				// The agent the copy was made from, and the copy it was queued for, checked before anything of the source is read,
				// on the gate a deletion's clean-up takes. A record with no recipient, or one that is not an incarnation, is final.
				const bound = own((await engine.harness().snapshot(CopySources, context()))?.copies, to);
				if (bound === undefined || bound.from !== from || !uuid(bound.recipient)) return undefined;
				target.incarnation = bound.recipient;
				queued = JSON.stringify(bound);
				if (!(await stillQueued())) return undefined;
				// Its identity, profile and stamp as one agent's, read together (#1756).
				const expected: Expected = { incarnation: (await stored(from))?.incarnation }, now = await mine(from, expected);
				if (now === undefined) return undefined;
				const { owner, stamp } = now;
				let list = (now.agent.variables ?? []).filter((each) => each.set && names.includes(each.name));
				if ("owner" in bound) {
					if (!uuid(bound.owner) || owner !== bound.owner) return undefined;
				} else {
					// A name whose revision is still the one queued. A value set again has a new one, and another agent of the id none
					// of these; a move to an item of the agent's own (`move`) keeps them, so what it moved is still copied.
					list = list.filter(({ name }) => {
						const entry = own(stamp?.names, name), revision = own(bound.revisions, name);
						return uuid(revision) && entry?.set === true && entry.revision === revision;
					});
					if (uuid(owner)) {
						if (list.length === 0) return undefined;
						// The revisions hold of its own item only as the stamp's generation is the one sealed in it, read with its values.
						const item = await values.readItem(ownerAccount(owner));
						if (item.generation === undefined || item.generation !== stamp?.generation) return undefined;
						return Object.fromEntries(list.flatMap(({ name }) => Object.hasOwn(item.values, name) ? [[name, item.values[name]!]] : []));
					}
				}
				return usable(from, list, expected);
			});
			// Again once the source is read: the copy deleted meanwhile, its record with it, or another given its id, takes nothing.
			if (source === undefined || !(await stillQueued())) return false;
			// Each write is for that agent alone: `changeValue` checks it on the copy's gate and in each of its commits.
			for (const name of names) {
				const value = own(source, name);
				if (value !== undefined) await changeValue(to, name, value, target, true);
			}
			return true;
		},
	};

	return {
		// Not waited for: the engine need not wait for the Keychain to start, and a command reads what it needs anyway.
		start: async () => {
			hasRevisionDocument = (await engine.harness().snapshot(VariableRevisions, context())) !== undefined;
			try { await retireOrphans(); } catch (error) {
				engine.log("variables: deleted agents' identities could not be retired:", unnamed(error));
			}
			void check();
		},
		handlers: {
			/** Set or replace the value of one of an agent's variables, adding the name if it is new. */
			"variables.set": async (params) => {
				const agent = agentOf(params);
				const name = variableName(params.name);
				const value = variableValue(params.value);
				const list = agent.variables ?? [];
				if (!list.some((variable) => variable.name === name) && list.length >= MAX_VARIABLES) throw new Error(`An agent can have ${MAX_VARIABLES} variables at most.`);
				// For the agent asked about, as it is now, never another given its id before the change is made (#1756).
				await changeValue(agent.id, name, value, { incarnation: agent.incarnation });
				return {};
			},
			/** Remove one of an agent's variables, its value with it. */
			"variables.remove": async (params) => {
				const agent = agentOf(params);
				if (typeof params.name !== "string") throw new Error("Say which variable to remove.");
				const name = params.name;
				await changeValue(agent.id, name, undefined, { incarnation: agent.incarnation });
				return {};
			},
		},
		// The copy gets the names, not the values: a secret is not copied without the person doing it.
		agentDuplicated: async (sourceId, copyId) => {
			const names = (engine.agents()[sourceId]?.variables ?? []).map((variable) => ({ name: variable.name, set: false }));
			if (names.length > 0) await gated(copyId, async () => {
				proof.delete(copyId);
				await edit(copyId, { incarnation: (await stored(copyId))?.incarnation }, () => names);
			});
		},
		// In the delete's own commit (#1756): its identity and its stamp go with it, or stay with it if the delete is refused,
		// so no later agent of the id can take them whatever happens after. Through `tx` alone: a commit may run this again or
		// be refused, so the proof launch holds is forgotten once the delete is stored (`deletingAgent`), never here.
		agentDeletingIn: async (tx, agentId) => {
			await retireIn(tx, agentId, own((await tx.existingDoc(Agents))?.agents, agentId));
			// A copy queued for it is no one's to take once it is gone: not another agent's given its id after.
			const copies = (await tx.existingDoc(CopySources))?.copies;
			if (copies !== undefined && Object.hasOwn(copies, agentId)) delete copies[agentId];
			return undefined;
		},
		// Once the agent is deleted (agents.delete asks it after its commit): the items retired with it are removed. An item
		// named by its id goes only when its stamp proves all of it: one restored from another history, one a copy was cut off
		// for, or one proven in part, leaves another agent's values as they are. What it throws is said in engine.log.
		deletingAgent: (agentId) => {
			// At once, not after a change queued on the gate: nothing launches on a proof of an agent that is gone, and no
			// change asked for it follows its incarnation to another agent of the id.
			proof.delete(agentId);
			rebound.delete(agentId);
			return gated(agentId, async () => {
				proof.delete(agentId);
				await retireGone(agentId);
				for (const [token, item] of await retiredNow()) if (item.id === agentId) await clear(token, item);
			});
		},
	};
};
