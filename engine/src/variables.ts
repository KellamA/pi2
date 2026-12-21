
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
const own = <T>(record: Record<string, T> | undefined, key: string): T | undefined =>
	record && Object.hasOwn(record, key) ? record[key] : undefined;
const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

// Each agent's own identity, by its id, the name of its item (`ownerAccount`). Removed with the agent. Never sent, logged
// or put in a profile: the profile's wire shape stays names and `set` alone.
const VariableOwners = defineDoc<{ agents: Record<string, string> }>({
	kind: "pi2.variableOwners", scope: "session", version: 1, initial: () => ({ agents: {} }), checkpointWhen: () => true,
});
const ownerAccount = (owner: string): string => `variables/owner/${owner}`;

// What a copy carrying over queued (carryover.ts, `carry.secrets`) must still be copying from when its values are copied
// (#1756). A template's id is the one its name makes, so the agent a copy was made from can be deleted, and another given
// its id, before the queue runs. Recorded by the copy's id (a copy's own, never reused) in the commit that queues it: the
// source's identity, or, for values in an item named by its id that its stamp proves, each name's revision then. Private
// as the identities are: never sent, logged, reported or put in a profile. A copy queued without one (by an engine
// before this) takes nothing: its names stay unset, for the person to set.
type CopySource = { from: string; owner: string } | { from: string; revisions: Record<string, string> };
const CopySources = defineDoc<{ copies: Record<string, CopySource> }>({
	kind: "pi2.variableCopySources", scope: "session", version: 1, initial: () => ({ copies: {} }), checkpointWhen: () => true,
});

/**
 * In the commit that queues a copy of `names` from agent `from` to agent `to`: what `copyAgentValues` checks `from` still
 * is when it reads them. Reads no value and no Keychain item. A name the source cannot be shown to have a value for, by
 * its identity or its stamp, is never copied.
 */
export async function bindCopySource(tx: Tx, from: string, to: string, names: readonly string[]): Promise<void> {
	const owner = own((await tx.doc(VariableOwners)).agents, from);
	let source: CopySource = { from, revisions: {} };
	if (uuid(owner)) source = { from, owner };
	else if (running?.hasRevisionDocument()) {
		const list = own((await tx.doc(Agents)).agents, from)?.variables ?? [];
		const stamp = own((await tx.doc(VariableRevisions)).agents, from);
		if (uuid(stamp?.generation)) source = { from, revisions: Object.fromEntries(names.flatMap((name) => {
			const entry = own(stamp?.names, name);
			return entry?.set === true && uuid(entry.revision) && list.some((each) => each.name === name && each.set) ? [[name, entry.revision]] : [];
		})) };
	}
	(await tx.doc(CopySources)).copies[to] = source;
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
 * and `proven` has, and every name marked set is proven. Only such an item is the agent's to change where it is or to
 * remove; one proven in part may hold another history's values, and is left exactly as it is.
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
	const agent = own((await tx.doc(Agents)).agents, agentId);
	const stamp = names.length === 0 || !running?.hasRevisionDocument() ? undefined : own((await tx.doc(VariableRevisions)).agents, agentId);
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
		return { values, marker: stored[MARKER] };
	}

	/** The marker and the values must come from the very same read, never from the command cache. */
	async readItem(account: string): Promise<{ values: Record<string, string>; generation: string | undefined }> {
		const { values, marker } = await this.#load(account);
		const generation = Array.isArray(marker) && marker.length === 2 && uuid(marker[0]) && marker[1] === seal(marker[0], values) ? marker[0] : undefined;
		return { values, generation };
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

let running:
	| {
			values(agent: AgentProfile): Promise<Record<string, string>>;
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
 * Only from the agent the copy was made from (#1756), as `bindCopySource` recorded it when the copy was queued, checked on
 * the source's gate with the read of its values: false, with nothing read or copied, when none was recorded or `from` is
 * not that agent now (deleted, and another given its id). That is final: the copy's names stay unset, for the person.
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
 * from the Keychain, rather than run a command without what the person gave it.
 */
export async function agentVariables(id: number): Promise<Record<string, string>> {
	if (running === undefined) return {};
	const agent = conversationAgent(running.meta(id), running.agents());
	if (agent === undefined || !(agent.variables ?? []).some((variable) => variable.set)) return {};
	try {
		return await running.values(agent);
	} catch (error) {
		throw new Error(`The variables you gave ${agent.name} could not be read from the Keychain, so the command was not run: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** `values`: where the values are kept, the Keychain but in a test's stand-in. */
export const variables = (host: Parameters<Feature>[0], engine: Engine, values = new VariableValues()): ReturnType<Feature> => {
	const context = () => engine.context();
	// A snapshot, not tx.doc, which would make the document only to read it.
	const ownerOf = async (id: string): Promise<unknown> => own((await engine.harness().snapshot(VariableOwners, context()))?.agents, id);
	const proof = new Map<string, Stamp>();
	const locks = new Map<string, Promise<unknown>>();
	// Hold across both stores, not just the item write. Launch consults only the last verified, uninvalidated proof.
	async function gated<T>(id: string, fn: () => Promise<T>): Promise<T> {
		const next = (locks.get(id) ?? Promise.resolve()).catch(() => {}).then(fn);
		locks.set(id, next);
		try { return await next; } finally { if (locks.get(id) === next) locks.delete(id); }
	}
	const stored = async (id: string) => own((await engine.harness().snapshot(Agents, context()))?.agents, id);
	const stampOf = async (id: string) => own((await engine.harness().snapshot(VariableRevisions, context()))?.agents, id);
	/**
	 * Where the agent's values are: its own item, or the item named by its id as far as `legacyProof` proves it, read fresh
	 * with its marker; undefined when it has neither. The item named by the id is read only when a stamp could prove it.
	 */
	const where = async (id: string, list: readonly AgentVariable[]):
		Promise<{ account: string; legacy?: undefined } | { account: string; legacy: { item: Item; proven: ReadonlySet<string> } } | undefined> => {
		const owner = await ownerOf(id);
		if (uuid(owner)) return { account: ownerAccount(owner) };
		const stamp = await stampOf(id);
		if (!uuid(stamp?.generation)) return undefined;
		const account = variablesAccount(id), item = await values.readItem(account), proven = legacyProof(stamp, item, list);
		return proven && { account, legacy: { item, proven } };
	};
	/** The values of `list`'s set names the agent may be given. */
	const usable = async (id: string, list: readonly AgentVariable[]): Promise<Record<string, string>> => {
		if (!list.some((each) => each.set)) return {};
		const at = await where(id, list);
		if (at === undefined) return {};
		const kept = at.legacy ? at.legacy.item.values : await values.read(at.account);
		return Object.fromEntries(list.flatMap(({ name, set }) => {
			const value = set && (!at.legacy || at.legacy.proven.has(name)) ? own(kept, name) : undefined;
			return value === undefined ? [] : [[name, value]];
		}));
	};
	// tx.doc would create a document that did not exist. Cold startup reads metadata only.
	let hasRevisionDocument = false;
	const putStamp = async (id: string, stamp: Stamp | undefined) => {
		await engine.harness().commit(async (tx) => {
			const { agents } = await tx.doc(VariableRevisions);
			if (stamp) agents[id] = stamp;
			else delete agents[id];
		}, context());
		hasRevisionDocument = true;
	};

	/** Change the profile and publish any new stamp in one commit. */
	const edit = async (agentId: string, change: (list: AgentVariable[]) => AgentVariable[], stamp?: (list: AgentVariable[]) => Stamp) => {
		await engine.harness().commit(async (tx) => {
			const agent = (await tx.doc(Agents)).agents[agentId];
			if (agent === undefined) throw new Error(`Unknown agent: ${agentId}`);
			const list = change(JSON.parse(JSON.stringify(agent.variables ?? [])));
			if (stamp) (await tx.doc(VariableRevisions)).agents[agentId] = stamp(list);
			agent.variables = list;
		}, context());
	};
	/**
	 * A new identity for an agent with no item of its own, recorded before its item is written, with the pending mark when
	 * the id is stamped. Only for an agent that exists now: one deleted meanwhile has its identity removed by its clean-up.
	 */
	const mint = async (id: string, pending: boolean): Promise<string> => {
		const owner = randomUUID();
		await engine.harness().commit(async (tx) => {
			if (own((await tx.doc(Agents)).agents, id) === undefined) throw new Error(`Unknown agent: ${id}`);
			(await tx.doc(VariableOwners)).agents[id] = owner;
			if (pending) (await tx.doc(VariableRevisions)).agents[id] = { generation: null, names: {} };
		}, context());
		if (pending) hasRevisionDocument = true;
		return ownerAccount(owner);
	};
	/**
	 * Forget the identity before removing anything, so that values a failed removal leaves are given to no later agent of
	 * the id. `account`: the agent's own item, or one named by its id that is proven its own; nothing else is removed.
	 */
	const retire = async (id: string, account: string | undefined, owned: boolean, stamped: boolean): Promise<void> => {
		proof.delete(id);
		if (owned || stamped) {
			await engine.harness().commit(async (tx) => {
				if (owned) delete (await tx.doc(VariableOwners)).agents[id];
				if (stamped) (await tx.doc(VariableRevisions)).agents[id] = { generation: null, names: {} };
			}, context());
		}
		if (stamped) hasRevisionDocument = true;
		try {
			if (account !== undefined) await values.forget(account);
		} catch (error) {
			throw new Error(`Its variables could not be removed from the Keychain, and are left under its account, which no agent reads (${error instanceof Error ? error.message : String(error)}).`);
		}
		if (stamped) await putStamp(id, undefined);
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
	const changeValue = (id: string, name: string, value: string | undefined, copy = false): Promise<void> => gated(id, async () => {
		const change = (list: AgentVariable[]) => value === undefined ? list.filter((each) => each.name !== name)
			: copy ? list.map((each) => each.name === name ? { name, set: true } : each) : withValue(list, name);
		if (copy) {
			const variable = (await stored(id))?.variables?.find((each) => each.name === name);
			if (!variable || variable.set) return;
		}
		const stamp = await stampOf(id);
		const list = (await stored(id))?.variables ?? [];
		const at = await where(id, list);
		// A set name this agent cannot show is its own is shown as not set, in the same commit: the person sets it again.
		const shown = (list: AgentVariable[]) => change(list.map((each) =>
			!each.set || each.name === name || (at !== undefined && (!at.legacy || at.legacy.proven.has(each.name))) ? each : { name: each.name, set: false }));
		if (at?.legacy && !whole(at.legacy.item, at.legacy.proven, list)) return move(id, at.legacy, stamp!, list, name, value, shown);
		let account = at?.account;
		if (account === undefined) {
			proof.delete(id);
			// It has no item of its own to remove from, and one its id names that is not proven stays as it is.
			if (value === undefined) return edit(id, shown, stamp ? () => ({ generation: null, names: {} }) : undefined);
			account = await mint(id, stamp !== undefined);
		}
		if (!stamp) {
			// Only an agent's own item is ever unstamped: one named by its id is proven by its stamp alone.
			if (value === undefined) { await edit(id, shown); await values.remove(account, name); }
			else if (!copy) { await values.set(account, name, value); await edit(id, shown); }
			else if (await values.setUnlessSet(account, name, value)) await edit(id, shown);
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
			await putStamp(id, { generation: null, names: {} });
			await values.writeStamped(account, next, generation, value === undefined ? "the change" : "the value");
		} catch (error) {
			// As before, a failed removal must not leave the value available to ordinary commands.
			if (value === undefined) await edit(id, shown);
			throw error;
		}
		await edit(id, shown, (list) => minted(generation, list, before, name));
	});

	/**
	 * A change to an agent whose item named by its id is proven in part only: what that item proves, with the change, goes
	 * into a new item of the agent's own, with the revisions it had, and the item named by the id is left exactly as it is,
	 * used by no agent from then. If the new item cannot be written, the agent is put back on the old one, with the stamp
	 * that proves it, so nothing proven is lost; a removal that fails still takes the name off the profile, as below.
	 */
	const move = async (id: string, legacy: { item: Item; proven: ReadonlySet<string> }, stamp: Stamp, list: readonly AgentVariable[], name: string,
		value: string | undefined, shown: (list: AgentVariable[]) => AgentVariable[]): Promise<void> => {
		proof.delete(id);
		const kept = Object.fromEntries(list.flatMap(({ name: each, set }) =>
			set && legacy.proven.has(each) && Object.hasOwn(legacy.item.values, each) ? [[each, legacy.item.values[each]!]] : []));
		if (value === undefined) delete kept[name];
		const next = value === undefined ? kept : { ...kept, [name]: value };
		const owner = randomUUID(), account = ownerAccount(owner), generation = randomUUID();
		await engine.harness().commit(async (tx) => {
			if (own((await tx.doc(Agents)).agents, id) === undefined) throw new Error(`Unknown agent: ${id}`);
			(await tx.doc(VariableOwners)).agents[id] = owner;
			(await tx.doc(VariableRevisions)).agents[id] = { generation: null, names: {} };
		}, context());
		hasRevisionDocument = true;
		try {
			await values.writeStamped(account, next, generation, value === undefined ? "the change" : "the value");
		} catch (error) {
			try {
				await engine.harness().commit(async (tx) => {
					const owners = (await tx.doc(VariableOwners)).agents;
					if (own(owners, id) === owner) delete owners[id];
					(await tx.doc(VariableRevisions)).agents[id] = stamp;
				}, context());
			} catch (undo) {
				engine.log(`variables of agent ${id}: a change could not be undone, so the values it had are shown as not set until they are set again:`, unnamed(undo));
			}
			try { await values.forget(account); } catch (undo) {
				engine.log(`variables of agent ${id}: a change that failed left a copy of some values in the Keychain, used by no agent:`, unnamed(undo));
			}
			if (value === undefined) await edit(id, shown);
			throw error;
		}
		await edit(id, shown, (current) => minted(generation, current, stamp, name));
	};

	const prepare = (id: string, names: readonly string[]) => gated(id, async () => {
		if (names.length === 0) return await stored(id) ? new Map<string, SelectedValue>() : undefined;
		proof.delete(id);
		try {
			const list = (await stored(id))?.variables;
			if (!list || names.some((name) => !list.some((each) => each.name === name && refusal(name) === undefined))) return undefined;
			const stamp = await stampOf(id), at = await where(id, list);
			if (at?.legacy) {
				// Proven as far as it goes and never repaired: what it does not prove the person sets again.
				const { item, proven } = at.legacy;
				if (list.some(({ name, set }) => set && !proven.has(name)) || names.some((name) => !proven.has(name))) return undefined;
				const selected = revisions(stamp, list, names);
				if (!selected) return undefined;
				proof.set(id, stamp!);
				return new Map([...selected].map(([name, revision]) => [name, { revision, value: list.find((each) => each.name === name)!.set ? item.values[name] : undefined }]));
			}
			let account = at?.account;
			const item: Item = account === undefined ? { values: {}, generation: undefined } : await values.readItem(account);
			// An absent or damaged item can be stamped empty only when the profile expects no set values.
			if (list.some(({ name, set }) => set && !Object.hasOwn(item.values, name))) return undefined;
			const selected = stamp && item.generation === stamp.generation ? revisions(stamp, list, names) : undefined;
			if (!selected) {
				const next = minted(randomUUID(), list);
				if (account === undefined) account = await mint(id, true);
				else await putStamp(id, { generation: null, names: {} });
				await values.writeStamped(account, item.values, next.generation!, "the change");
				await putStamp(id, next);
				return undefined; // Repair is not verification of the previously allowed binding.
			}
			proof.set(id, stamp!);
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
					const list = (await stored(agent.id))?.variables;
					if (!list?.some((each) => each.set)) return;
					const at = await where(agent.id, list);
					if (!at || at.legacy) {
						const proven = at?.legacy?.proven;
						if (list.every((each) => !each.set || proven?.has(each.name))) return;
						proof.delete(agent.id);
						await edit(agent.id, (current) => current.map((each) => (each.set && !proven?.has(each.name) ? { name: each.name, set: false } : each)));
						engine.log(`variables of agent ${agent.id}: some could not be shown to be its own, and are shown as not set until they are set again`);
						return;
					}
					const kept = await values.read(at.account);
					if (list.every((variable) => !variable.set || Object.hasOwn(kept, variable.name))) return;
					proof.delete(agent.id);
					const stamp = await stampOf(agent.id);
					await edit(agent.id, (current) => current.map((variable) => ({ ...variable, set: variable.set && Object.hasOwn(kept, variable.name) })),
						stamp ? () => ({ generation: null, names: {} }) : undefined);
					engine.log(`variables of agent ${agent.id}: some had no value in the Keychain, and are shown as not set`);
				});
			} catch (error) {
				engine.log(`variables of agent ${agent.id} could not be read from the Keychain:`, error instanceof Error ? error.message : error);
			}
		}
	};

	/**
	 * An identity whose agent is gone, its clean-up never run (the engine stopped between the delete's commit and it):
	 * retired here, before any request, so that a later agent given the id never takes it. Its item goes after, on its gate.
	 */
	const retireOrphans = async () => {
		const owners = (await engine.harness().snapshot(VariableOwners, context()))?.agents ?? {};
		const agents = (await engine.harness().snapshot(Agents, context()))?.agents;
		const orphans = Object.entries(owners).filter((entry): entry is [string, string] => uuid(entry[1]) && own(agents, entry[0]) === undefined);
		// A stamp too: kept, it would prove the item named by the id to the next agent given it, to change or remove.
		const stamps = Object.entries((await engine.harness().snapshot(VariableRevisions, context()))?.agents ?? {})
			.filter(([id]) => own(agents, id) === undefined);
		if (orphans.length === 0 && stamps.length === 0) return;
		await engine.harness().commit(async (tx) => {
			const doc = await tx.doc(VariableOwners), now = (await tx.doc(Agents)).agents;
			for (const [id, owner] of orphans) if (own(now, id) === undefined && own(doc.agents, id) === owner) delete doc.agents[id];
			if (stamps.length === 0) return;
			const revisions = (await tx.doc(VariableRevisions)).agents;
			for (const [id, stamp] of stamps) {
				if (own(now, id) === undefined && JSON.stringify(own(revisions, id)) === JSON.stringify(stamp)) delete revisions[id];
			}
		}, context());
		// The item named by the id goes as its agent's deletion would have taken it: only when the stamp proves all of it.
		for (const [id, stamp] of stamps) {
			if (uuid(own(owners, id))) continue;
			gated(id, async () => {
				const account = await provenWhole(id, stamp);
				if (account !== undefined) await values.forget(account);
			}).catch((error) => {
				engine.log(`variables of deleted agent ${id} could not be removed from the Keychain:`, unnamed(error));
			});
		}
		for (const [id, owner] of orphans) {
			gated(id, () => values.forget(ownerAccount(owner))).catch((error) => {
				engine.log(`variables of deleted agent ${id} could not be removed from the Keychain:`, error instanceof Error ? error.message : error);
			});
		}
	};

	running = {
		values: (agent) => usable(agent.id, agent.variables ?? []),
		meta: (id) => host.meta(id as never),
		agents: () => engine.agents(),
		prepare,
		hasRevisionDocument: () => hasRevisionDocument,
		revisionsNow: (id, names) => {
			if (names.length > 0 && locks.has(id)) return undefined;
			const agent = own(engine.agents(), id);
			return revisions(proof.get(id), agent && (agent.variables ?? []), names);
		},
		copy: async (from, to, names) => {
			// Only what the source's profile, as stored now, says has a value: its account may hold values a deleted agent of
			// the same id left there (its clean-up failed), which are no one's to copy (#1462).
			// On the source's gate, so that where its values are is read with its profile; and only what it may be given.
			const source = await gated(from, async () => {
				// The agent the copy was made from, checked before anything of it is read, on the gate a deletion's clean-up takes.
				const bound = own((await engine.harness().snapshot(CopySources, context()))?.copies, to);
				if (bound === undefined || bound.from !== from) return undefined;
				const owner = await ownerOf(from);
				let list = ((await stored(from))?.variables ?? []).filter((each) => each.set && names.includes(each.name));
				if ("owner" in bound) {
					if (!uuid(bound.owner) || owner !== bound.owner) return undefined;
				} else {
					// An identity since is another agent's, or values set again: none of them is what was queued.
					if (uuid(owner)) return undefined;
					const stamp = await stampOf(from);
					list = list.filter(({ name }) => {
						const entry = own(stamp?.names, name), revision = own(bound.revisions, name);
						return uuid(revision) && entry?.set === true && entry.revision === revision;
					});
				}
				return usable(from, list);
			});
			if (source === undefined) return false;
			for (const name of names) {
				const value = own(source, name);
				if (value !== undefined) await changeValue(to, name, value, true);
			}
			return true;
		},
	};

	return {
		// Not waited for: the engine need not wait for the Keychain to start, and a command reads what it needs anyway.
		start: async () => {
			hasRevisionDocument = (await engine.harness().snapshot(VariableRevisions, context())) !== undefined;
			try { await retireOrphans(); } catch (error) {
				engine.log("variables: deleted agents' identities could not be retired:", error instanceof Error ? error.message : error);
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
				await changeValue(agent.id, name, value);
				return {};
			},
			/** Remove one of an agent's variables, its value with it. */
			"variables.remove": async (params) => {
				const agent = agentOf(params);
				if (typeof params.name !== "string") throw new Error("Say which variable to remove.");
				const name = params.name;
				await changeValue(agent.id, name, undefined);
				return {};
			},
		},
		// The copy gets the names, not the values: a secret is not copied without the person doing it.
		agentDuplicated: async (sourceId, copyId) => {
			const names = (engine.agents()[sourceId]?.variables ?? []).map((variable) => ({ name: variable.name, set: false }));
			if (names.length > 0) await gated(copyId, async () => {
				proof.delete(copyId);
				await edit(copyId, () => names);
			});
		},
		// Once the agent is deleted (agents.delete asks it after its commit): what it throws is said in engine.log.
		deletingAgent: (agentId) => gated(agentId, async () => {
			const owned = uuid(await ownerOf(agentId)), stamp = await stampOf(agentId);
			// An item named by its id is removed only when its stamp proves all of it: a profile restored from another history,
			// one a copy was cut off for, or one proven in part, leaves another agent's values as they are. One that cannot be
			// read is left too.
			let account: string | undefined;
			try { account = owned ? (await where(agentId, []))?.account : await provenWhole(agentId, stamp); } catch { account = undefined; }
			await retire(agentId, account, owned, stamp !== undefined);
		}),
	};
};
