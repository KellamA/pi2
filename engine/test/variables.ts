// Real document commits, stand-in Keychain. No engine process, socket, or platform credential store.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineDoc, Harness, type Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { agentsEvent } from "../src/appevents.ts";
import { createBackup, restoreBackup } from "../src/backup.ts";
import type { Host } from "../src/extensions.ts";
import type { Client } from "../src/clients.ts";
import type { Engine, FeatureParts } from "../src/features.ts";
import { agents, setAgents } from "../src/indexes.ts";
import { agentRequests, makeStarters, wireAgentRequests } from "../src/agentrequests.ts";
import { Memory } from "../src/knowledge.ts";
import { Projects } from "../src/projects.ts";
import { Schedules } from "../src/schedules.ts";
import { agentOf, Agents, type AgentVariable, Library, type Meta, scheduleRunsAs, starterAgents } from "../src/state.ts";
import { agentVariables, bindCopySource, copyAgentValues, forgetCopySources, prepareVariableValues, refusal, VariableValues, type VariableObjects, variableRevisionsIn, variableRevisionsNow, variables, variablesAccount } from "../src/variables.ts";

// The lead's own item, as an engine since #1756 keeps it; `legacy` the item named by its id alone, as engines before kept.
const lead = "lead", copy = "copy", leadOwner = "0f0e0d0c-0b0a-4908-8706-050403020100", account = `variables/owner/${leadOwner}`;
// The incarnation the lead's profile holds, and its identity is recorded for, as an engine since #1756 keeps them.
const leadIncarnation = "1f1e1d1c-1b1a-4918-9716-151413121110";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const legacy = variablesAccount(lead);
const A = "FIRST", B = "SECOND", U = "UNSET";
const markerKey = "!pi2-variable-generation";
const a = "stand-in-first-secret", b = "stand-in-second-secret", replacement = "stand-in-replacement";
const profile = [{ name: A, set: true }, { name: B, set: true }, { name: U, set: false }];
// Read the real document in the fixture without exporting its private token from the engine.
const StampDoc = defineDoc<{ agents: Record<string, { generation: string | null; names: Record<string, { set: boolean; revision: string }> }> }>({
	kind: "pi2.variableRevisions", scope: "session", version: 1, initial: () => ({ agents: {} }), checkpointWhen: () => true,
});
const OwnerDoc = defineDoc<{ agents: Record<string, string>; bound?: Record<string, string>; left?: Record<string, { id: string; owner?: string }> }>({
	kind: "pi2.variableOwners", scope: "session", version: 1, initial: () => ({ agents: {} }), checkpointWhen: () => true,
});
type StampEntry = { generation: string | null; names: Record<string, { set: boolean; revision: string }> };
// What carrying over's commit records of a queued copy (`bindCopySource`), private as the rest, for a record as an engine
// before this kept it, or damaged.
type CopyEntry = { from: string; owner?: string; revisions?: Record<string, string>; recipient?: string };
const CopyDoc = defineDoc<{ copies: Record<string, CopyEntry> }>({
	kind: "pi2.variableCopySources", scope: "session", version: 1, initial: () => ({ copies: {} }), checkpointWhen: () => true,
});

/** An item as an engine of #1387 stamped it, its generation sealed with its values, and the stamp that proves it. */
function stamped(values: Record<string, string>, marks: Record<string, boolean>, generation = randomUUID()) {
	const seal = createHash("sha256").update(JSON.stringify([generation, Object.keys(values).sort().map((name) => [name, values[name]])])).digest("hex");
	const names = Object.fromEntries(Object.entries(marks).map(([name, set]) => [name, { set, revision: randomUUID() }]));
	return { item: { ...values, [markerKey]: [generation, seal] } as Record<string, unknown>, stamp: { generation, names } as StampEntry };
}

function latch() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

/**
 * By default the lead's values are in an item of its own. `legacy`: a snapshot of an engine before #1756, its values in
 * the item named by its id, with no identity, and the stamp the database held for it, if any.
 */
async function fixture(t: TestContext, names: AgentVariable[] = profile, raw: Record<string, unknown> = { [A]: a, [B]: b }, old?: { stamp?: StampEntry }) {
	const home = mkdtempSync(join(process.env.PI2_SCRATCH ?? tmpdir(), "pi2-variable-revisions-"));
	let db: Harness, feature: ReturnType<typeof variables>;
	const items = new Map<string, Record<string, unknown>>();
	items.set(old ? legacy : account, raw);
	const logs: unknown[][] = [], calls: string[] = [];
	// `meta`: what the conversation every command asks for (1) is, by the agent it runs as.
	const store = { beforeWrite: async () => {}, afterWrite: async () => {}, beforeRead: async () => {}, failCommits: false, afterCommit: async () => {}, failSnapshots: false, meta: { agentId: lead } as { agentId: string } };
	const objects: VariableObjects = {
		async read(key) { calls.push(`read ${key}`); await store.beforeRead(); return structuredClone(items.get(key)); },
		async write(key, value) { calls.push(`write ${key}`); await store.beforeWrite(); items.set(key, structuredClone(value) as Record<string, unknown>); await store.afterWrite(); },
		async delete(key) { calls.push(`delete ${key}`); items.delete(key); },
		exclusive: async (_key, change) => change(), // The feature's two-store gate, not this fixture, serializes agent writes.
	};
	const commit = <T>(fn: (tx: Tx) => Promise<T>) => db.commit(fn, context);
	const refresh = async () => setAgents((await db.snapshot(Agents, context))!.agents);
	const blank = (id: string, variables: AgentVariable[], createdAt: number, incarnation?: string) =>
		({ id, name: id, description: "", color: "blue" as const, model: null, thinkingLevel: null, instructions: "", access: "ask" as const, cwd: null, delegates: [], maxTurns: null, createdAt, variables, ...(incarnation === undefined ? {} : { incarnation }) });
	// The feature's own commits, which `store.failCommits` refuses, as a database that cannot be written would; `afterCommit`
	// runs once one is stored, and may answer with an error all the same. `failSnapshots`: what is stored cannot be read.
	const harness = {
		commit: async (fn: (tx: Tx) => Promise<unknown>, at: typeof context) => {
			if (store.failCommits) throw new Error("stand-in refused the commit");
			const result = await db.commit(fn, at);
			await store.afterCommit();
			return result;
		},
		snapshot: (...args: Parameters<Harness["snapshot"]>) => store.failSnapshots ? Promise.reject(new Error("stand-in could not read")) : db.snapshot(...args),
	};
	/** `between` runs while the database is closed, as a restore is made with no engine running. `seed`: false starts on the agents as stored. */
	async function restart(between?: () => unknown, seed = true) {
		await db?.close(context);
		await between?.();
		db = await Harness.open(await openNodeSqliteStorage(join(home, "session.sqlite")), { registry: createRegistry(), models: createModels() }, context);
		if (seed) await commit(async (tx) => {
			const { agents } = await tx.doc(Agents);
			const fresh = agents[lead] === undefined;
			if (fresh) {
				if (!old) {
					const owners = await tx.doc(OwnerDoc);
					owners.agents[lead] = leadOwner;
					owners.bound ??= {};
					owners.bound[lead] = leadIncarnation;
				} else if (old.stamp) (await tx.doc(StampDoc)).agents[lead] = structuredClone(old.stamp);
			}
			if (fresh) agents[lead] = blank(lead, structuredClone(names), 1, old ? undefined : leadIncarnation);
			agents[copy] ??= blank(copy, [], 2);
		});
		if (seed) await refresh();
		else setAgents((await db.snapshot(Agents, context))?.agents ?? {});
		feature = variables({ meta: () => store.meta } as unknown as Host, { harness: () => harness, context: () => context, agents: () => agents, log: (...parts: unknown[]) => { logs.push(parts); } } as unknown as Engine, new VariableValues(objects));
		await feature.start!();
		// Drain existing startup reconciliation's reads, without extra fixture timing or touching another account's store.
		for (const id of [lead, copy]) await prepareVariableValues(id, []);
		if (seed) await refresh();
	}
	t.after(async () => { try { await db?.close(context); } finally { rmSync(home, { recursive: true, force: true }); } });
	await restart();
	const request = async (kind: string, name: string, value?: string, agentId = lead) => {
		const answer = await feature.handlers![`variables.${kind}`]!({ agentId, name, value });
		await refresh();
		return JSON.stringify(answer);
	};
	const read = (names: string[], id = lead) => commit((tx) => variableRevisionsIn(tx, id, names));
	const prepare = (names: string[], id = lead) => prepareVariableValues(id, names);
	const now = (names: string[], id = lead) => variableRevisionsNow(id, names);
	return { home, restart, refresh, request, read, prepare, now, items, calls, objects, store, logs, commit,
		/**
		 * As carrying over queues a copy of `from`'s values (carryover.ts), in a commit of its own, which gives the copy its own
		 * incarnation; then the engine's profiles follow it, as its watch of the agents does. `unbind`, as an engine before #1756 queued it.
		 */
		bind: async (names: string[], to = copy, from = lead) => { await commit((tx) => bindCopySource(tx, from, to, names)); await refresh(); },
		unbind: (to = copy) => commit((tx) => forgetCopySources(tx, [to])),
		/** As carrying over's commit that queues a copy, refused after it has bound it: nothing of it is stored. */
		bindRefused: (names: string[], to = copy, from = lead) => commit(async (tx) => {
			await bindCopySource(tx, from, to, names);
			throw new Error("stand-in refused the queue");
		}),
		/** Change what is recorded of a queued copy, as an engine before this recorded it, or as damaged. */
		copySource: (change: (source: CopyEntry) => void, to = copy) => commit(async (tx) => { change((await tx.doc(CopyDoc)).copies[to]!); }),
		/** The stamp an engine before #1756 kept for `id`, as a database restored or upgraded holds it. */
		putStamp: (id: string, entry: StampEntry) => commit(async (tx) => { (await tx.doc(StampDoc)).agents[id] = structuredClone(entry); }),
		/**
		 * As agents.delete's commit with `undefined`; else a new profile, as agents.save gives a new agent of that id, with an
		 * incarnation of its own; `incarnation` null: none, as an engine before #1756 made it, or carrying over makes a copy.
		 */
		setProfile: async (id: string, variables: AgentVariable[] | undefined, incarnation: string | null = randomUUID(), createdAt = 3) => {
			await commit(async (tx) => {
				if (variables === undefined) await feature.agentDeletingIn!(tx, id);
				const { agents } = await tx.doc(Agents);
				if (variables === undefined) delete agents[id];
				else agents[id] = blank(id, variables, createdAt, incarnation ?? undefined);
			});
			await refresh();
		},
		/** As an engine before #1756 deleted an agent, or a list of agents lost: no feature asked. */
		lose: async (id: string) => {
			await commit(async (tx) => { delete (await tx.doc(Agents)).agents[id]; });
			await refresh();
		},
		/** As agents.delete's commit, asking the feature in it; `refused`, as another feature's check refuses it there. */
		remove: async (id: string, refused = false) => {
			await commit(async (tx) => {
				await feature.agentDeletingIn!(tx, id);
				if (refused) throw new Error("stand-in refused the delete");
				delete (await tx.doc(Agents)).agents[id];
			});
			await refresh();
		},
		owners: async () => (await db.snapshot(OwnerDoc, context))?.agents ?? {},
		/** The incarnation each id's records are bound to. */
		bindings: async () => (await db.snapshot(OwnerDoc, context))?.bound ?? {},
		/** A record of an item to remove, under a token of its own, as the engine keeps them. */
		retire: (record: { id: string; owner: string }) => commit(async (tx) => {
			const doc = await tx.doc(OwnerDoc) as unknown as { retired?: Record<string, unknown> };
			doc.retired ??= {};
			doc.retired[randomUUID()] = record;
		}),
		retired: async () => Object.values((await db.snapshot(OwnerDoc, context) as { retired?: Record<string, unknown> } | undefined)?.retired ?? {}),
		left: async () => Object.values((await db.snapshot(OwnerDoc, context))?.left ?? {}),
		/** agents.save, agents.duplicate and agents.delete as the engine answers them, on this database and feature, and `more`. */
		wire: (...more: FeatureParts[]) => wireAgentRequests({ harness: db, context, log: (...parts: unknown[]) => { logs.push(parts); }, host: { features: [feature, ...more] } as unknown as Host }),
		dup: () => feature.agentDuplicated!(lead, copy), forget: (id: string) => feature.deletingAgent!(id), stamp: () => db.snapshot(StampDoc, context),
		/** The agent's own item, if it has one. */
		accountOf: async (id: string) => { const owner = (await db.snapshot(OwnerDoc, context))?.agents[id]; return owner === undefined ? undefined : `variables/owner/${owner}`; },
		owned: () => [...items.keys()].filter((key) => key.startsWith("variables/owner/")),
		profileBytes: async (id: string) => JSON.stringify((await db.snapshot(Agents, context))?.agents[id]),
		dropStamp: () => commit((tx) => tx.retireDoc(StampDoc)),
		dropAgents: () => commit((tx) => tx.retireDoc(Agents)),
		legacyList: (change: (list: AgentVariable[]) => AgentVariable[]) => commit(async (tx) => {
			const agent = (await tx.doc(Agents)).agents[lead]!;
			agent.variables = change(agent.variables!);
		}),
	};
}

test("never-stamped set, remove and copy keep the stored bytes of each agent's own item", async (t) => {
	const f = await fixture(t, [{ name: A, set: true }], { FIRST: a });
	const leadHead = '{"id":"lead","name":"lead","description":"","color":"blue","model":null,"thinkingLevel":null,"instructions":"","access":"ask","cwd":null,"delegates":[],"maxTurns":null,"createdAt":1,"variables":';
	const copyHead = '{"id":"copy","name":"copy","description":"","color":"blue","model":null,"thinkingLevel":null,"instructions":"","access":"ask","cwd":null,"delegates":[],"maxTurns":null,"createdAt":2,"variables":';
	const raw = async (id: string) => JSON.stringify(f.items.get((await f.accountOf(id)) ?? ""));
	// The incarnation stays as it was; the copy is given one of its own as its identity is first recorded.
	const incarnations: Record<string, string | undefined> = { [lead]: leadIncarnation, [copy]: undefined };
	const bytes = async (id: string) => {
		const stored = await f.profileBytes(id), at = stored.match(/,"incarnation":"([0-9a-f-]{36})"}$/);
		if (incarnations[id] !== undefined || at !== null) assert.equal(at?.[1], incarnations[id] ??= at![1]);
		assert.ok(!JSON.stringify(agentsEvent()).includes("incarnation"), "never sent");
		return at === null ? stored : `${stored.slice(0, at.index)}}`;
	};
	assert.equal(await bytes(lead), leadHead + '[{"name":"FIRST","set":true}]}');
	assert.equal(await raw(lead), '{"FIRST":"stand-in-first-secret"}');
	assert.equal(await f.request("set", B, b), "{}");
	assert.equal(await bytes(lead), leadHead + '[{"name":"FIRST","set":true},{"name":"SECOND","set":true}]}');
	assert.equal(await raw(lead), '{"FIRST":"stand-in-first-secret","SECOND":"stand-in-second-secret"}');
	assert.equal(await f.request("remove", A), "{}");
	assert.equal(await bytes(lead), leadHead + '[{"name":"SECOND","set":true}]}');
	assert.equal(await raw(lead), '{"SECOND":"stand-in-second-secret"}');
	assert.equal(await bytes(copy), copyHead + '[]}');
	await f.dup();
	assert.equal(await bytes(copy), copyHead + '[{"name":"SECOND","set":false}]}');
	assert.equal(await raw(copy), undefined);
	await f.bind([B]);
	await copyAgentValues(lead, copy, [B]);
	assert.equal(await bytes(copy), copyHead + '[{"name":"SECOND","set":true}]}');
	assert.ok(incarnations[copy] !== undefined && incarnations[copy] !== leadIncarnation);
	assert.equal(await raw(copy), '{"SECOND":"stand-in-second-secret"}', "the first copy gives the copy an item of its own");
	assert.notEqual(await f.accountOf(copy), account);
	assert.equal(await bytes(lead), leadHead + '[{"name":"SECOND","set":true}]}');
	assert.equal(await raw(lead), '{"SECOND":"stand-in-second-secret"}');
	assert.equal(f.items.has(legacy) || f.items.has(variablesAccount(copy)), false, "nothing is named by an id alone");
	assert.equal(await f.stamp(), undefined);
});

for (const stamped of [false, true]) test(`__proto__ is an own value on ${stamped ? "a stamped" : "an unstamped"} account`, async (t) => {
	const name = "__proto__", f = await fixture(t, [{ name: U, set: false }], {});
	const prototype = Object.getOwnPropertyDescriptors(Object.prototype);
	if (stamped) await f.prepare([U]);
	const values = () => new VariableValues(f.objects);
	assert.equal(await f.request("set", name, a), "{}");
	assert.ok(Object.hasOwn(f.items.get(account)!, name));
	assert.deepEqual(await values().read(account), { [name]: a });
	assert.deepEqual(await agentVariables(1), { [name]: a });
	await f.dup(); await f.refresh();
	if (stamped) await f.prepare([name], copy);
	await f.bind([name]);
	await copyAgentValues(lead, copy, [name]);
	assert.equal((await values().read((await f.accountOf(copy))!))[name], a);
	if (!stamped) {
		assert.equal(await f.request("remove", name), "{}");
		assert.equal(f.items.has(account), false, "legacy removal deletes the last value and item");
		await f.request("set", name, a);
		assert.equal(await f.prepare([name]), undefined);
	}
	const bound = (await f.read([name]))?.get(name);
	assert.ok(bound);
	assert.ok((await values().readItem(account)).generation, "the item seals with the own value");
	assert.deepEqual(await f.prepare([name]), new Map([[name, { revision: bound, value: a }]]));
	f.items.get(account)![name] = replacement; // The property is already own; an edit must also invalidate its seal.
	assert.equal(await f.prepare([name]), undefined);
	assert.equal(await f.request("remove", name), "{}");
	assert.deepEqual(Object.keys(f.items.get(account)!), [markerKey]);
	assert.equal(await f.read([name]), undefined);
	assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), prototype);
});

test("an unstamped item refuses; selected values and unset revisions; restart and read-only binding; unchanged wire bytes", async (t) => {
	const f = await fixture(t);
	const golden = JSON.stringify(agentsEvent());
	const unstampedAnswer = await f.request("set", A, a);
	assert.equal(unstampedAnswer, "{}");
	assert.deepEqual(f.items.get(account), { [A]: a, [B]: b }, "ordinary writes do not stamp an unselected account");
	f.calls.length = 0;
	assert.equal(await f.read([A, U]), undefined);
	assert.equal(await f.stamp(), undefined, "legacy binding read does not create a document");
	assert.equal(f.now([A]), undefined);
	assert.deepEqual(await f.prepare([]), new Map());
	assert.deepEqual(f.calls, []);
	assert.equal(await f.prepare([A, U]), undefined, "first preparation stamps but does not prove an old binding");
	assert.deepEqual(f.calls, [`read ${account}`, `write ${account}`]);
	f.calls.length = 0;
	const bound = await f.read([A, U]);
	assert.ok(bound && bound.get(A) && bound.get(U));
	assert.deepEqual(await f.read([A, U]), bound);
	assert.equal(await f.read([A], copy), undefined);
	assert.equal(await f.read(["UNKNOWN"]), undefined);
	assert.deepEqual(f.calls, [], "read revisions without reading the item");
	assert.equal(f.now([A, U]), undefined, "repair alone is not a preparation proof");
	assert.deepEqual(await f.prepare([A, U]), new Map([[A, { revision: bound.get(A), value: a }], [U, { revision: bound.get(U), value: undefined }]]));
	assert.deepEqual(f.calls, [`read ${account}`], "values and revisions came from one item read");
	assert.deepEqual(f.now([A, U]), bound);
	assert.deepEqual(await agentVariables(1), { [A]: a, [B]: b }, "the ordinary caller receives no metadata");
	const marker = Object.entries(f.items.get(account)!).find(([, value]) => typeof value !== "string")!;
	assert.ok(refusal(marker[0]));
	assert.equal(JSON.stringify(agentsEvent()), golden);
	assert.equal(await f.request("set", A, a), unstampedAnswer);
	assert.equal(JSON.stringify(agentsEvent()), golden);
	assert.deepEqual(f.logs, []);
	const all = (await f.read([A, B, U]))!;
	assert.deepEqual(await f.stamp(), { agents: { [lead]: {
		generation: (f.items.get(account)![markerKey] as string[])[0],
		names: { [A]: { set: true, revision: all.get(A) }, [B]: { set: true, revision: all.get(B) }, [U]: { set: false, revision: all.get(U) } },
	} } }, "no value, content hash or seal in the durable document");
	const stable = await f.read([A, U]);
	f.calls.length = 0;
	await f.restart();
	assert.deepEqual(f.calls, [`read ${account}`], "only existing startup reconciliation reads; no marker write or proof");
	assert.equal(f.now([A, U]), undefined);
	assert.deepEqual(await f.read([A, U]), stable);
	await f.prepare([A, U]);
	assert.deepEqual(f.now([A, U]), stable);
});

test("every set, same-value replacement, clear, and remove/re-add gets a fresh revision", async (t) => {
	const f = await fixture(t);
	await f.prepare([A, B, U]);
	const original = (await f.read([A, B, U]))!, seen = new Set(original.values());
	async function fresh(name: string, value: string | undefined) {
		const bound = (await f.read([name]))!.get(name)!;
		assert.ok(bound && !seen.has(bound));
		seen.add(bound);
		assert.deepEqual((await f.prepare([name]))?.get(name), { revision: bound, value });
	}
	await f.request("set", U, ""); await fresh(U, ""); // Empty is set, not absent.
	await f.request("set", A, a); await fresh(A, a);
	await f.request("set", A, replacement); await fresh(A, replacement);
	assert.equal((await f.read([B]))?.get(B), original.get(B), "another variable's revision does not move");
	assert.equal(await f.request("remove", A), "{}");
	assert.equal(await f.read([A]), undefined);
	assert.equal(await f.prepare([A]), undefined);
	await f.request("set", A, replacement); await fresh(A, replacement);
	delete f.items.get(account)![A]; // Existing startup reconciliation marks a value lost from the item as unset.
	await f.restart();
	assert.equal(await f.read([A]), undefined);
	assert.equal(await f.prepare([A]), undefined);
	await fresh(A, undefined);
});

test("an absent item can be stamped empty only with no set name; recovery invalidates before repair", async (t) => {
	const f = await fixture(t, [{ name: U, set: false }], {});
	f.items.delete(account);
	f.calls.length = 0;
	assert.equal(await f.prepare([U]), undefined);
	assert.deepEqual(f.calls, [`read ${account}`, `write ${account}`]);
	assert.deepEqual(Object.keys(f.items.get(account)!), [markerKey]);
	const unset = (await f.read([U]))?.get(U);
	assert.ok(unset);
	assert.deepEqual(await f.prepare([U]), new Map([[U, { revision: unset, value: undefined }]]));
	await f.request("set", A, a);
	assert.ok(await f.prepare([A, U]));
	f.items.delete(account);
	f.calls.length = 0;
	assert.equal(await f.prepare([U]), undefined, "even an unselected missing set value refuses live");
	assert.deepEqual(f.calls, [`read ${account}`]);
	assert.equal(f.items.has(account), false, "preparation must not overwrite the absent backing item");
	assert.equal(f.now([A, U]), undefined);
	await f.restart();
	assert.equal(agents[lead]!.variables!.find(({ name }) => name === A)?.set, false);
	assert.deepEqual((await f.stamp())?.agents[lead], { generation: null, names: {} });
	assert.equal(await f.read([U]), undefined, "recovery invalidates even the name that was already unset");
});

test("an absent revision document cannot authenticate a newer marked item", async (t) => {
	const f = await fixture(t);
	await f.prepare([A]);
	const old = await f.read([A]), newerItem = structuredClone(f.items.get(account));
	assert.ok(old && await f.prepare([A]));
	await f.dropStamp();
	await f.restart();
	assert.equal(await f.stamp(), undefined);
	assert.deepEqual(f.items.get(account), newerItem);
	assert.equal(await f.read([A]), undefined);
	assert.equal(await f.prepare([A]), undefined);
	assert.equal(f.now([A]), undefined);
	const prepared = await f.prepare([A]);
	assert.equal(prepared?.get(A)?.value, a);
	assert.notEqual(prepared?.get(A)?.revision, old.get(A));
});

for (const mode of ["replace", "add", "set then remove", "restore older item", "edit with marker intact"]) test(`old approval cannot survive ${mode}`, async (t) => {
	const empty = mode === "set then remove";
	const f = await fixture(t, empty ? [{ name: U, set: false }] : profile, empty ? {} : { [A]: a, [B]: b });
	if (empty) f.items.delete(account);
	const names = [empty ? U : A];
	await f.prepare(names);
	const previous = structuredClone(f.items.get(account));
	if (mode === "restore older item") await f.request("set", A, replacement);
	const old = await f.read(names);
	assert.ok(await f.prepare(names));
	const expectedReads = mode === "set then remove" ? 0 : 1;
	// Replay old VariableValues.read/set/remove: read string members, rewrite only strings, delete the last value.
	const legacy = Object.fromEntries(Object.entries(f.items.get(account) ?? {}).filter(([, value]) => typeof value === "string"));
	if (mode === "replace") f.items.set(account, { ...legacy, [A]: replacement });
	else if (mode === "restore older item") f.items.set(account, previous!);
	else if (mode === "edit with marker intact") f.items.get(account)![A] = replacement;
	else {
		f.items.set(account, { ...legacy, EXTRA: replacement });
		await f.legacyList((list) => [...list, { name: "EXTRA", set: true }]);
		if (empty) { await f.legacyList((list) => list.filter(({ name }) => name !== "EXTRA")); f.items.delete(account); }
	}
	f.calls.length = 0;
	await f.restart();
	assert.equal(f.calls.length, expectedReads);
	assert.equal(f.now(names), undefined);
	assert.equal(await f.prepare(names), undefined, "never pair current values with old revisions");
	assert.notDeepEqual(await f.read(names), old);
	assert.ok(await f.prepare(names));
});

test("pending writes and uncertain commits fail closed, including after restart", async (t) => {
	const f = await fixture(t);
	await f.prepare([A]); await f.prepare([A]);
	const prior = await f.read([A]);
	const entered = latch(), release = latch();
	f.store.beforeWrite = async () => { entered.resolve(); await release.promise; };
	f.store.afterWrite = async () => { throw new Error("stand-in lost completion after storing the item"); };
	const write = assert.rejects(f.request("set", A, replacement), /lost completion/);
	await entered.promise;
	try {
		assert.equal(f.now([A]), undefined);
		assert.equal(await f.read([A]), undefined, "pending is persisted before the item can change");
	} finally { release.resolve(); await write; }
	f.store.beforeWrite = f.store.afterWrite = async () => {};
	await f.restart();
	assert.equal(await f.read([A]), undefined, "restart does not trust a cut-off write");
	assert.equal(await f.prepare([A]), undefined);
	const current = await f.prepare([A]);
	assert.equal(current?.get(A)?.value, replacement);
	assert.notEqual(current?.get(A)?.revision, prior?.get(A));
	f.store.beforeRead = async () => { throw new Error(`unavailable: ${replacement}`); };
	assert.equal(await f.prepare([A]), undefined);
	assert.equal(f.now([A]), undefined, "a failed verification cannot leave the earlier proof live");
});

test("two overlapping writes publish in order without pairing old values with new revisions", async (t) => {
	const f = await fixture(t);
	await f.prepare([A, U]); await f.prepare([A, U]);
	const entered = latch(), release = latch();
	f.store.afterWrite = async () => { entered.resolve(); await release.promise; };
	const first = f.request("set", U, a);
	await entered.promise;
	const before = f.calls.length, second = f.request("set", A, replacement);
	try {
		await setImmediate();
		assert.equal(f.calls.length, before, "a queued writer cannot even read the item yet");
		assert.equal(f.now([A, U]), undefined);
		assert.equal(await f.read([A, U]), undefined);
		await f.refresh();
		assert.equal(agents[lead]!.variables!.find((variable) => variable.name === U)!.set, false);
	} finally { release.resolve(); await Promise.all([first, second]); }
	assert.equal((await f.prepare([A, U]))?.get(U)?.value, a);
	assert.equal((await f.prepare([A, U]))?.get(A)?.value, replacement);
});

test("synchronous proof refuses immediately when a write is queued and after it settles", async (t) => {
	const f = await fixture(t);
	await f.prepare([A]); await f.prepare([A]);
	const old = f.now([A]);
	assert.ok(old);
	const write = f.request("set", A, a);
	const immediate = f.now([A]);
	await write;
	assert.equal(immediate, undefined, "queueing takes the fence before the write callback runs");
	assert.equal(f.now([A]), undefined, "settling cannot revive pre-write proof");
	assert.notDeepEqual(await f.read([A]), old);
	assert.ok(await f.prepare([A]));
	assert.deepEqual(f.now([A]), await f.read([A]));
});

test("a writer queued during a held preparation read cannot reuse that preparation's proof", async (t) => {
	const f = await fixture(t);
	await f.prepare([A]); await f.prepare([A]);
	const old = f.now([A])?.get(A);
	assert.ok(old);
	const entered = latch(), release = latch(), writing = latch(), finishWrite = latch();
	f.store.beforeRead = async () => { entered.resolve(); await release.promise; };
	f.store.beforeWrite = async () => { writing.resolve(); await finishWrite.promise; };
	const preparing = f.prepare([A]);
	await entered.promise;
	const calls = [...f.calls], write = f.request("set", A, replacement);
	try {
		await setImmediate();
		assert.deepEqual(f.calls, calls, "the write waits without reading the item during verification");
		assert.equal(f.now([A]), undefined);
		release.resolve();
		assert.deepEqual(await preparing, new Map([[A, { revision: old, value: a }]]));
		assert.equal(f.now([A]), undefined, "a verified read cannot bypass an already queued write");
		await writing.promise;
		assert.equal(f.now([A]), undefined);
	} finally { release.resolve(); finishWrite.resolve(); await Promise.all([preparing, write]); }
	assert.equal(f.now([A]), undefined);
	const after = (await f.prepare([A]))?.get(A);
	assert.equal(after?.value, replacement);
	assert.notEqual(after?.revision, old);
});

test("the reserved spelling is refused by the handler and a string marker never reaches ordinary environments or copies", async (t) => {
	const f = await fixture(t, [], { [markerKey]: replacement });
	await assert.rejects(f.request("set", markerKey, a), /not a name a shell can use/);
	assert.deepEqual(f.items.get(account), { [markerKey]: replacement });
	assert.deepEqual(await new VariableValues(f.objects).read(account), {});
	// A legacy/damaged profile really asks the projection and copy paths for that exact key.
	await f.legacyList(() => [{ name: markerKey, set: true }]);
	await f.refresh();
	assert.deepEqual(await agentVariables(1), {});
	await f.dup();
	await f.bind([markerKey]);
	await copyAgentValues(lead, copy, [markerKey]);
	assert.equal(f.items.has(variablesAccount(copy)), false);
	// With the private incarnation the queue gave it, which is never sent.
	assert.match((await f.profileBytes(copy))!, /"variables":\[\{"name":"!pi2-variable-generation","set":false\}\],"incarnation":"[0-9a-f-]{36}"\}$/);
});

test("copy has its own marker, forget removes it, and MCP writes stay unchanged", async (t) => {
	const f = await fixture(t);
	await f.prepare([A]);
	await f.dup(); await f.refresh();
	assert.equal(await f.prepare([A], copy), undefined, "a first preparation gives the copy an item of its own");
	const copyAccount = (await f.accountOf(copy))!, accounts: Record<string, string> = { [lead]: account, [copy]: copyAccount };
	assert.notEqual(copyAccount, account);
	const generation = (id: string) => (f.items.get(accounts[id]!)?.[markerKey] as string[] | undefined)?.[0];
	assert.ok(generation(copy));
	assert.notEqual(generation(copy), generation(lead));
	assert.equal((await f.prepare([A], copy))?.get(A)?.value, undefined);
	await f.bind([A]);
	await copyAgentValues(lead, copy, [A]); await f.refresh();
	assert.deepEqual(Object.keys(f.items.get(copyAccount)!), [A, markerKey]);
	assert.ok(generation(copy));
	assert.equal(generation(copy), (await f.stamp())?.agents[copy]?.generation);
	assert.notEqual(generation(copy), generation(lead));
	const copied = (await f.prepare([A], copy))?.get(A);
	assert.equal(copied?.value, a);
	assert.notEqual(copied?.revision, (await f.read([A]))?.get(A));
	await f.remove(copy);
	assert.equal(await f.accountOf(copy), undefined, "its identity goes in the delete's own commit");
	assert.ok(f.items.has(copyAccount), "its item only after");
	await f.forget(copy);
	assert.equal(f.items.has(copyAccount), false);
	assert.equal(await f.accountOf(copy), undefined, "its identity goes with it");
	assert.equal(f.items.has(variablesAccount(copy)), false);
	assert.equal(await f.read([A], copy), undefined);
	const mcp = new VariableValues(f.objects);
	await mcp.set("mcp-variables/server", A, a);
	assert.deepEqual(f.items.get("mcp-variables/server"), { [A]: a });
});

// #1756: an agent of no project takes the id its name makes, so an agent made after one was deleted can be given its id,
// and with it its Keychain item. A database restored from before the deletion brings the older profile back, its names
// marked set, while the item holds the newer agent's values. Commands, a check's launch and a copy must not be given
// them, and the newer agent's value must stay kept. The older agent's values are in its own item, or, from an engine
// before #1756, in the item named by its id, which its stamp proves or not.
const kinds = ["own item", "proven item named by the id", "unproven item named by the id"] as const;
function older(t: TestContext, kind: (typeof kinds)[number]) {
	if (kind === "own item") return fixture(t);
	if (kind === "unproven item named by the id") return fixture(t, profile, { [A]: a, [B]: b }, {});
	const proven = stamped({ [A]: a, [B]: b }, { [A]: true, [B]: true, [U]: false });
	return fixture(t, profile, proven.item, { stamp: proven.stamp });
}
for (const kind of kinds) for (const variant of ["never stamped", "stamped", "deletion clean-up failed"] as const) {
	test(`a restored older profile does not take the values of a newer agent given its id (${kind}, ${variant})`, async (t) => {
		const f = await older(t, kind), newer = "stand-in-newer-agent-secret";
		const before = structuredClone(f.items.get(legacy));
		if (variant === "stamped") { await f.prepare([A]); assert.ok(await f.prepare([A])); }
		const folder = join(f.home, "backups");
		mkdirSync(folder);
		const backup = await createBackup(f.home, folder);
		await f.setProfile(lead, undefined);
		if (variant === "deletion clean-up failed") {
			const remove = f.objects.delete;
			f.objects.delete = async () => { throw new Error("stand-in removal refused"); };
			// An item named by the id that is not proven is the agent's to remove no more than to use.
			try {
				if (kind === "unproven item named by the id") await f.forget(lead);
				else await assert.rejects(f.forget(lead), /could not be removed/);
			} finally { f.objects.delete = remove; }
		} else await f.forget(lead);
		await f.setProfile(lead, []);
		await f.request("set", A, newer);
		await f.restart(() => restoreBackup(f.home, backup));
		assert.deepEqual(agents[lead]?.variables?.map(({ name }) => name), [A, B, U], "the older profile is back");
		const commands = (await agentVariables(1))[A];
		await f.prepare([A]); // A first preparation may repair; the second is what a check launches with.
		const launch = (await f.prepare([A]))?.get(A)?.value;
		await f.dup(); await f.refresh();
		await f.bind([A]);
		await copyAgentValues(lead, copy, [A]);
		const copied = f.items.get((await f.accountOf(copy)) ?? "")?.[A];
		const kept = [...f.items.values()].some((item) => item[A] === newer);
		assert.deepEqual({ commands: commands === newer, launch: launch === newer, copied: copied === newer, kept },
			{ commands: false, launch: false, copied: false, kept: true });
		if (kind === "unproven item named by the id") assert.deepEqual(f.items.get(legacy), before, "left exactly as it was");
		assert.equal(f.items.has(variablesAccount(copy)), false);
	});
}

const owners = (f: Awaited<ReturnType<typeof fixture>>) => f.owned().filter((key) => key !== account);

test("a new agent of a deleted agent's id keeps an item of its own; what a failed clean-up left is never read, copied or changed", async (t) => {
	const f = await fixture(t), newer = "stand-in-newer-agent-secret";
	await f.prepare([A]); assert.ok(await f.prepare([A]));
	await f.setProfile(lead, undefined);
	const remove = f.objects.delete;
	f.objects.delete = async () => { throw new Error("stand-in removal refused"); };
	try { await assert.rejects(f.forget(lead), /could not be removed/); } finally { f.objects.delete = remove; }
	const left = JSON.stringify(f.items.get(account));
	f.calls.length = 0;
	// A new profile of the id that says, wrongly, that it has a value: it is given none of what was left.
	await f.setProfile(lead, [{ name: A, set: true }, { name: U, set: false }]);
	assert.deepEqual(await agentVariables(1), {});
	assert.equal(await f.prepare([A]), undefined);
	await f.dup(); await f.refresh();
	await f.bind([A]);
	await copyAgentValues(lead, copy, [A]);
	assert.equal(f.items.has(variablesAccount(copy)), false);
	await f.restart();
	assert.equal(agents[lead]!.variables!.find(({ name }) => name === A)?.set, false, "startup shows it as not set");
	assert.equal(await f.prepare([U]), undefined, "a first preparation stamps an item of its own");
	assert.deepEqual((await f.prepare([U]))?.get(U)?.value, undefined);
	assert.ok(await f.prepare([U]));
	await f.request("set", A, newer);
	const [mine, ...more] = owners(f);
	assert.ok(mine && more.length === 0);
	assert.equal(f.items.get(mine)![A], newer);
	assert.equal((await f.prepare([A]))?.get(A)?.value, newer);
	assert.deepEqual(await agentVariables(1), { [A]: newer });
	assert.ok(!JSON.stringify(agentsEvent()).includes(mine.slice("variables/owner/".length)), "the identity is never sent");
	await f.setProfile(lead, undefined);
	await f.forget(lead);
	assert.deepEqual(owners(f), [], "deleting it removes its own item");
	await f.setProfile(lead, []);
	await f.request("set", A, replacement);
	assert.equal(owners(f).length, 1);
	assert.notEqual(owners(f)[0], mine, "the next agent of the id is never given the identity before");
	assert.ok(left);
	assert.equal(f.items.has(account), false, "what the failed clean-up left goes at the next start");
	assert.deepEqual(f.calls.filter((call) => call.endsWith(` ${account}`)), [`delete ${account}`], "and never read: only removed, by the start's clean-up");
});

test("an identity whose agent was deleted without its clean-up is removed at startup, and never given to the next agent of the id", async (t) => {
	const f = await fixture(t), third = "third", value = "stand-in-third-secret";
	await f.setProfile(third, []);
	await f.request("set", A, value, third);
	const [old] = owners(f);
	assert.equal(f.items.get(old!)?.[A], value);
	await f.setProfile(third, undefined); // The delete's commit; the engine stopped before its clean-up.
	await f.restart();
	await f.prepare([], third); // After the clean-up startup queued on its gate.
	assert.deepEqual(owners(f), []);
	await f.setProfile(third, [{ name: A, set: true }]);
	assert.equal(await f.prepare([A], third), undefined);
	await f.request("set", A, replacement, third);
	assert.equal(owners(f).length, 1);
	assert.notEqual(owners(f)[0], old);
	assert.equal((await f.prepare([A], third))?.get(A)?.value, undefined, "a first preparation repairs");
	assert.equal((await f.prepare([A], third))?.get(A)?.value, replacement);
});

test("an agent's identity goes in its delete's own commit; a refused delete keeps it; a new agent of the id or a queued copy never takes it", async (t) => {
	const f = await fixture(t), newer = "stand-in-newer-agent-secret";
	await f.dup(); await f.refresh();
	await f.bind([A, B]); // A copy carrying over queued from this agent.
	await f.prepare([A]);
	const held = await f.prepare([A]);
	assert.ok(held && f.now([A]));
	await assert.rejects(f.remove(lead, true), /refused the delete/);
	assert.equal(await f.accountOf(lead), account, "a refused delete keeps its identity");
	assert.deepEqual(await f.retired(), []);
	assert.deepEqual(await agentVariables(1), { [A]: a, [B]: b });
	assert.deepEqual(f.now([A]), new Map([[A, held.get(A)!.revision]]), "and the proof a launch holds: the commit rolled back changed nothing outside it");
	await f.remove(lead);
	assert.equal(await f.accountOf(lead), undefined, "gone with the agent, before any clean-up");
	// Another agent given its id before the delete's request has forgotten the proof, its names marked as the stamp's.
	await f.setProfile(lead, profile);
	assert.equal(f.now([A]), undefined, "a proof holds for its own incarnation alone");
	// Before its clean-up runs, another agent is given its id, and a value of its own.
	await f.setProfile(lead, [{ name: A, set: false }, { name: B, set: false }]);
	await f.request("set", A, newer);
	const theirs = (await f.accountOf(lead))!;
	assert.notEqual(theirs, account);
	assert.deepEqual(await agentVariables(1), { [A]: newer });
	assert.equal(await copyAgentValues(lead, copy, [A, B]), false, "the queued copy takes nothing of either");
	assert.equal(await f.accountOf(copy), undefined);
	const remove = f.objects.delete;
	f.objects.delete = async (key) => { throw new Error(`stand-in removal refused for ${key}`); };
	try {
		await assert.rejects(f.forget(lead), (error: Error) => /could not be removed/.test(error.message) && !error.message.includes("variables/owner/"));
	} finally { f.objects.delete = remove; }
	assert.deepEqual(f.items.get(theirs), { [A]: newer }, "the new agent's item is not touched");
	const { [markerKey]: _, ...left } = f.items.get(account)!; // Stamped by the preparation above.
	assert.deepEqual(left, { [A]: a, [B]: b }, "left, used by no agent");
	assert.equal((await f.retired()).length, 1);
	await f.restart();
	await f.prepare([], lead); // After the start's clean-up, on its gate.
	assert.equal(f.items.has(account), false, "removed at the next start");
	assert.deepEqual(await f.retired(), []);
	assert.deepEqual(await agentVariables(1), { [A]: newer });
	assert.ok(!JSON.stringify(f.logs).includes(leadOwner) && !JSON.stringify(agentsEvent()).includes(leadOwner), "no identity said");
});

test("a missing list of agents retires nothing; an agent given an id after it, made at the very same time or with no incarnation, takes nothing left for it", async (t) => {
	const f = await fixture(t), third = "third", item = variablesAccount(third);
	await f.dropAgents();
	f.calls.length = 0;
	await f.restart(undefined, false);
	await f.prepare([], lead);
	assert.equal((await f.owners())[lead], leadOwner, "no agent is shown to be gone");
	assert.deepEqual(await f.retired(), []);
	assert.equal(f.calls.length, 0, "no item read or removed");
	// The agent made again, as the starters are once the list is lost: the same id and time of making, its names marked
	// set. As an engine before #1756 made it, with no incarnation; then as this one does, with one of its own.
	for (const incarnation of [null, randomUUID()]) {
		await f.setProfile(lead, profile, incarnation, 1);
		await f.restart();
		assert.deepEqual(await agentVariables(1), {}, "given nothing");
		assert.deepEqual(agents[lead]!.variables!.map(({ set }) => set), [false, false, false], "shown as not set");
		assert.equal(f.now([A]), undefined);
	}
	await f.request("set", A, replacement);
	assert.notEqual(await f.accountOf(lead), account);
	assert.deepEqual(await agentVariables(1), { [A]: replacement });
	assert.deepEqual(f.items.get(account), { [A]: a, [B]: b }, "what was left is never removed: nothing shows its agent gone");
	assert.deepEqual(f.calls.filter((call) => call.endsWith(` ${account}`)), [], "nor read");
	assert.ok((await f.left()).some((record) => JSON.stringify(record).includes(leadOwner)), "set aside");
	assert.ok(!JSON.stringify(agentsEvent()).includes("incarnation") && !JSON.stringify(f.logs).includes(leadIncarnation));
	// A stamp an engine before this left for an agent it deleted, and a start that cannot set it aside.
	const proven = stamped({ [A]: a }, { [A]: true, [U]: false }), marks = [{ name: A, set: true }, { name: U, set: false }];
	f.items.set(item, structuredClone(proven.item));
	await f.setProfile(third, marks, null);
	await f.putStamp(third, proven.stamp);
	await f.lose(third);
	f.store.failCommits = true;
	try { await f.restart(); } finally { f.store.failCommits = false; }
	assert.deepEqual((await f.stamp())?.agents[third], proven.stamp, "the start could not set it aside");
	f.calls.length = 0;
	// A new agent of the id with no incarnation, as carrying over or an engine before this makes one, asking no hook; its
	// profile marks the names as the stamp did.
	await f.setProfile(third, marks, null);
	f.store.failCommits = true;
	try {
		assert.equal(await f.prepare([A], third), undefined, "still not retired: nothing used");
		assert.equal(f.now([A], third), undefined);
		await assert.rejects(f.request("set", U, replacement, third), /refused the commit/);
	} finally { f.store.failCommits = false; }
	assert.equal(await f.prepare([A], third), undefined);
	assert.equal((await f.stamp())?.agents[third], undefined, "set aside before anything of the id is used");
	await f.request("set", U, replacement, third);
	assert.equal((await f.prepare([A, U], third))?.get(A), undefined, "given none of it");
	await f.restart();
	await f.prepare([], third);
	assert.deepEqual(f.items.get(item), proven.item, "never removed: nothing shows which agent it was");
	assert.deepEqual(f.calls.filter((call) => call.endsWith(` ${item}`)), [], "never read, changed or removed");
	assert.equal(f.items.get((await f.accountOf(third))!)?.[U], replacement, "the new agent's own item kept");
});

test("agents.save gives a template its name's id names an incarnation of its own in its commit; a save keeps it, a copy never takes it, none is sent", async (t) => {
	const f = await fixture(t);
	f.wire();
	const save = async (agent: Record<string, unknown>) => {
		const { id } = await agentRequests["agents.save"]!({ agent }) as { id: string };
		await f.refresh();
		return id;
	};
	const helper = await save({ name: "Helper", incarnation: leadIncarnation });
	const made = agents[helper]!.incarnation!;
	assert.ok(uuid.test(made) && made !== leadIncarnation, "made in its commit, never taken from the request");
	await save({ id: helper, name: "Helper", description: "changed", incarnation: randomUUID() });
	assert.deepEqual([agents[helper]!.incarnation, agents[helper]!.description], [made, "changed"], "a save keeps it, and the edit");
	await f.request("set", A, a, helper);
	const { id: dup } = await agentRequests["agents.duplicate"]!({ id: helper }) as { id: string };
	await f.refresh();
	assert.equal(agents[dup]!.incarnation, undefined, "a copy takes none of its original's");
	await f.request("set", A, replacement, dup);
	assert.ok(uuid.test(agents[dup]!.incarnation!) && agents[dup]!.incarnation !== made, "its own, made as its identity is first recorded");
	const sent = JSON.stringify(agentsEvent());
	assert.ok(!sent.includes("incarnation") && !sent.includes(made), "never sent");
	// Deleted, and another made by the same name: an id of its own (#1765), a new incarnation, nothing of the first.
	const first = (await f.accountOf(helper))!;
	await agentRequests["agents.delete"]!({ id: helper });
	await f.refresh();
	const again = await save({ name: "Helper" });
	assert.notEqual(again, helper);
	assert.ok(uuid.test(agents[again]!.incarnation!) && agents[again]!.incarnation !== made);
	assert.equal(await f.accountOf(again), undefined);
	assert.equal(await f.accountOf(helper), undefined);
	assert.equal(f.items.has(first), false, "the first one's item went with it");
	assert.ok(!JSON.stringify(f.logs).includes(made), "never logged");
	// The starters, made again once the list of agents is lost: each a new incarnation, even made at the same moment.
	const [one, two] = [starterAgents(5), starterAgents(5)];
	assert.ok(one.every((agent, at) => uuid.test(agent.incarnation!) && agent.incarnation !== two[at]!.incarnation));
});

// #1765: agents.save, agents.duplicate and agents.delete as the engine answers them, on a real database, at one fixed time.
test("a new template never takes an id deleted or still named; an edit keeps its id and an unused name its slug; copies stay opaque", async (t) => {
	const f = await fixture(t);
	f.wire();
	t.mock.method(Date, "now", () => 1_000);
	const save = async (agent: Record<string, unknown>) => {
		const { id } = await agentRequests["agents.save"]!({ agent }) as { id: string };
		await f.refresh();
		return id;
	};
	const remove = async (id: string) => { await agentRequests["agents.delete"]!({ id }); await f.refresh(); };
	// What a commit read, as plain values: its drafts are not to be kept past it.
	const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
	const retired = () => f.commit(async (tx) => plain((await tx.doc(Agents)).retired ?? []));
	const conversation = (agentId: string, extra: Partial<Meta> = {}): Meta => ({ title: "Old", createdAt: 1_000, updatedAt: 1_000, access: "ask", agentId, ...extra });
	const schedule = (id: string, agentId: string) => ({
		id, title: "Old", agentId, prompt: "Go", repeat: { kind: "daily" as const, hour: 9, minute: 0 }, enabled: false,
		nextRunAt: null, lastRunAt: null, lastConversationId: null, pending: null, createdAt: 1_000,
	});

	// A name no agent has and nothing names keeps its slug; an ordinary edit, a rename too, keeps the id and the edit.
	const helper = await save({ name: "Helper" });
	assert.equal(helper, "helper");
	assert.equal(await save({ id: helper, name: "Helper", description: "Edited" }), helper);
	assert.deepEqual([agents[helper]!.name, agents[helper]!.description, agents[helper]!.createdAt], ["Helper", "Edited", 1_000]);
	assert.equal(await save({ id: helper, name: "Helper renamed" }), helper);
	assert.equal(await save({ id: helper, name: "Helper" }), helper);
	assert.deepEqual(await retired(), [], "nothing retired by a save");

	// Its conversation and schedule, then deleted: retired in the delete's own commit, the agent gone with it.
	await f.commit(async (tx) => {
		(await tx.doc(Library)).conversations["7"] = conversation(helper);
		(await tx.doc(Schedules)).schedules["s-helper"] = schedule("s-helper", helper);
	});
	await remove(helper);
	assert.deepEqual(await f.commit(async (tx) => plain([Object.hasOwn((await tx.doc(Agents)).agents, helper), (await tx.doc(Agents)).retired])), [false, [helper]]);

	// The same name at the very same millisecond: an id of its own, and the old conversation and schedule run as no one.
	const replacement = await save({ name: "Helper" });
	assert.equal(replacement, "helper-2");
	assert.equal(agents[replacement]!.createdAt, 1_000, "made at the same time as the first");
	const [meta, held] = await f.commit(async (tx) => plain([(await tx.doc(Library)).conversations["7"]!, (await tx.doc(Schedules)).schedules["s-helper"]!] as const));
	assert.equal(meta.agentId, helper, "no conversation is moved");
	assert.equal(held.agentId, helper, "no schedule is moved");
	assert.equal(agentOf(meta, agents), undefined);
	assert.equal(agents[scheduleRunsAs(held, agents, () => false)], undefined);
	// Again, with nothing naming the second: still never one retired.
	await remove(replacement);
	assert.equal(await save({ name: "Helper" }), "helper-3");
	assert.deepEqual(await retired(), [helper, replacement]);

	// Copies are opaque, each its own, whatever was deleted; deleting one retires it all the same.
	const opaque = /^helper-copy(?:-2)?-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
	const copies = await Promise.all([1, 2].map(async () => (await agentRequests["agents.duplicate"]!({ id: "helper-3" }) as { id: string }).id));
	await f.refresh();
	assert.ok(copies.every((id) => opaque.test(id)) && copies[0] !== copies[1], copies.join());
	await remove(copies[0]!);
	assert.deepEqual(await retired(), [helper, replacement, copies[0]]);

	// Ids deleted by an engine before the record, named by what was kept: a conversation (deleted too), a carried copy, a
	// schedule, notes, a copy's template, carrying over's records. Each name's slug is passed by; an unnamed one is not.
	await f.commit(async (tx) => {
		const { conversations } = await tx.doc(Library);
		conversations["8"] = conversation("scribe", { deleted: true });
		conversations["9"] = conversation("lead", { projectAgentId: "porter" });
		const { schedules } = await tx.doc(Schedules);
		schedules["s-herald"] = schedule("s-herald", "herald");
		schedules["s-copy"] = { ...schedule("s-copy", "lead"), projectAgentId: "usher", createdBy: { agentId: "crier", conversationId: 9 } };
		(await tx.doc(Memory)).agents["quill"] = { enabled: true, notes: [], next: 1 };
		const { agents: stored } = await tx.doc(Agents);
		stored[copy]!.template = { id: "mason", copiedAt: 1, templateUpdatedAt: 1 };
		const { carry } = await tx.doc(Projects);
		carry.copies["p-1 tanner"] = "tanner-copy";
		carry.secrets.push({ copyId: "weaver-copy", templateId: "weaver", names: [], tries: 0, lastError: null });
	});
	await f.refresh();
	for (const name of ["Scribe", "Porter", "Herald", "Usher", "Crier", "Quill", "Mason", "Tanner", "Weaver"]) {
		assert.equal(await save({ name }), `${name.toLowerCase()}-2`, name);
	}
	assert.equal(await save({ name: "Fresh" }), "fresh", "a name nothing names keeps its slug");

	// The record is durable: after a restart, the deleted ids are still passed by.
	await f.restart();
	f.wire();
	await remove("helper-3");
	assert.equal(await save({ name: "Helper" }), "helper-4");
	assert.deepEqual(await retired(), [helper, replacement, copies[0], "helper-3"]);
});

// #1765: an edit is begun on the engine's reading of the agents, and saved in a commit that may come after a delete's.
const phone = { device: { id: "stand-in-phone", session: "stand-in-session" } } as unknown as Client;
for (const [from, client] of [["the Mac", undefined], ["a paired phone", phone]] as const) {
	test(`an edit from ${from} begun before a delete never puts the agent back; a refused delete and an ordinary edit keep it`, async (t) => {
		const f = await fixture(t);
		t.mock.method(Date, "now", () => 1_000);
		// Another feature's check, in the delete's own commit: held there, and refusing it when told to.
		let entered = latch(), release = latch(), refuse: string | undefined;
		f.wire({ agentDeletingIn: async () => { entered.resolve(); await release.promise; return refuse; } });
		const save = async (agent: Record<string, unknown>) => (await agentRequests["agents.save"]!({ agent }, client) as { id: string }).id;
		const stored = () => f.commit(async (tx) => JSON.parse(JSON.stringify(await tx.doc(Agents))) as { agents: typeof agents; retired?: string[] });
		/** A delete of `id` held in its commit, and an edit begun meanwhile, waiting behind it. */
		const race = async (id: string) => {
			entered = latch(); release = latch();
			const deleting = agentRequests["agents.delete"]!({ id }, client);
			const settled = [deleting.then(() => "deleted", String)];
			await entered.promise;
			assert.ok(agents[id], "the edit begins while the engine still has the agent");
			settled.push(save({ id, name: "Helper", description: "Edited late" }).then(() => "saved", String));
			release.resolve();
			const outcome = await Promise.all(settled);
			await f.refresh();
			return outcome;
		};

		// An ordinary edit.
		const helper = await save({ name: "Helper" });
		await f.refresh();
		const made = agents[helper]!.incarnation!;
		assert.equal(await save({ id: helper, name: "Helper", description: "Edited" }), helper);
		await f.refresh();
		assert.deepEqual([agents[helper]!.description, agents[helper]!.incarnation], ["Edited", made]);
		await f.request("set", A, a, helper);

		// The delete refused in its commit: the agent stays, and the edit behind it is saved.
		refuse = "stand-in refused the delete";
		assert.deepEqual(await race(helper), ["Error: stand-in refused the delete", "saved"]);
		assert.deepEqual([agents[helper]!.description, agents[helper]!.incarnation, agents[helper]!.variables], ["Edited late", made, [{ name: A, set: true }]]);
		assert.equal((await stored()).retired, undefined);

		// The delete stored: the edit behind it is refused, and changes and logs nothing.
		refuse = undefined;
		const others = Object.keys(agents).filter((id) => id !== helper), logged = f.logs.length;
		assert.deepEqual(await race(helper), ["deleted", `Error: Unknown agent: ${helper}`]);
		const after = await stored();
		assert.deepEqual([Object.keys(after.agents), after.retired], [others, [helper]]);
		assert.equal(await f.accountOf(helper), undefined);
		assert.equal(f.logs.length, logged);
		assert.equal(await save({ name: "Helper" }), "helper-2", "the id stays retired");
		await f.refresh();

		// Another agent at the id, made at the very same time and by the same name, by the time the edit's commit runs: with
		// another incarnation, or with one where the first had none and its id was retired. It is left as it is.
		for (const had of [agents["helper-2"]!.incarnation, undefined]) {
			await f.commit(async (tx) => {
				const agent = (await tx.doc(Agents)).agents["helper-2"]!;
				if (had === undefined) delete agent.incarnation;
			});
			await f.refresh();
			assert.equal(agents["helper-2"]!.incarnation, had);
			const replacing = f.commit(async (tx) => {
				const doc = await tx.doc(Agents);
				doc.agents["helper-2"]!.incarnation = randomUUID();
				if (doc.retired?.includes("helper-2") !== true) doc.retired = [...(doc.retired ?? []), "helper-2"];
			});
			const late = assert.rejects(save({ id: "helper-2", name: "Helper", description: "For the first" }), /^Error: Unknown agent: helper-2$/);
			await Promise.all([replacing, late]);
			await f.refresh();
			assert.deepEqual([agents["helper-2"]!.description, agents["helper-2"]!.createdAt], ["", 1_000]);
			assert.notEqual(agents["helper-2"]!.incarnation, had);
		}
		assert.equal(await save({ id: "helper-2", name: "Helper", description: "For this one" }), "helper-2", "an edit begun on it is its own");

		// The same agent, given its first incarnation while the edit waits: saved, and it keeps that one.
		assert.equal(agents[copy]!.incarnation, undefined);
		const binding = f.commit((tx) => bindCopySource(tx, lead, copy, [A]));
		const saving = save({ id: copy, name: copy, description: "Edited" });
		await Promise.all([binding, saving]);
		await f.refresh();
		assert.equal(agents[copy]!.description, "Edited");
		assert.ok(uuid.test(agents[copy]!.incarnation!));
		assert.ok(!JSON.stringify(f.logs).includes(made), "no incarnation logged");
	});
}

// #1765: ids named only by another agent's delegates or maker, or only as the copy in carrying over's records, synthetic.
test("a new template passes by an id only an agent's delegates or madeBy, or carrying over's copy side, names", async (t) => {
	const f = await fixture(t);
	f.wire();
	const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
	const save = async (agent: Record<string, unknown>) => {
		const { id } = await agentRequests["agents.save"]!({ agent }) as { id: string };
		await f.refresh();
		return id;
	};
	const records = () => f.commit(async (tx) => {
		const stored = (await tx.doc(Agents)).agents[copy]!;
		const { carry } = await tx.doc(Projects);
		return plain([stored.delegates, stored.madeBy, carry.copies, carry.secrets, (await tx.doc(Agents)).retired ?? []] as const);
	});
	// Nothing retired them and no conversation, schedule or notes name them: each is reserved by one record alone.
	await f.commit(async (tx) => {
		const stored = (await tx.doc(Agents)).agents[copy]!;
		stored.delegates = ["runner"];
		stored.madeBy = { agentId: "smith", conversationId: 4 };
		const { carry } = await tx.doc(Projects);
		carry.copies["p-1 mason"] = "cooper";
		carry.secrets.push({ copyId: "fletcher", templateId: "glazier", names: [], tries: 0, lastError: null });
	});
	await f.refresh();
	const before = await records();
	assert.deepEqual(before[4], [], "nothing retired");
	for (const name of ["Runner", "Smith", "Cooper", "Fletcher", "Mason", "Glazier"]) {
		assert.equal(await save({ name }), `${name.toLowerCase()}-2`, name);
	}
	assert.equal(await save({ name: "Carter" }), "carter", "a name nothing names keeps its slug");
	assert.deepEqual(await records(), before, "no record that reserves an id is changed or moved");

	// The reference gone, as a delegate taken off or a record settled: reserved no longer, its id is given to the next
	// agent of that name, once the one that passed it by is deleted (and retired itself).
	await f.commit(async (tx) => {
		const stored = (await tx.doc(Agents)).agents[copy]!;
		stored.delegates = [];
		delete stored.madeBy;
		const { carry } = await tx.doc(Projects);
		delete carry.copies["p-1 mason"];
		carry.secrets.length = 0;
	});
	await f.refresh();
	for (const name of ["Runner", "Smith", "Cooper", "Fletcher"]) {
		await agentRequests["agents.delete"]!({ id: `${name.toLowerCase()}-2` });
		await f.refresh();
		assert.equal(await save({ name }), name.toLowerCase(), name);
	}
	assert.deepEqual((await records())[4], ["runner-2", "smith-2", "cooper-2", "fletcher-2"]);
});

// #1765: the starters as the engine makes them while no agent is there (`makeStarters`), on a real database.
test("starters made again once every agent is deleted or the list lost never take an id retired or still named; a first launch's keep theirs", async (t) => {
	const f = await fixture(t);
	f.wire();
	const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
	const made = () => f.commit(async (tx) => plain((await makeStarters(tx, 7)).map(({ id, delegates }) => [id, delegates])));
	const stored = () => f.commit(async (tx) => plain(await tx.doc(Agents)));
	const kept = () => f.commit(async (tx) => plain([(await tx.doc(Library)).conversations, (await tx.doc(Schedules)).schedules] as const));
	const save = async (agent: Record<string, unknown>) => {
		const { id } = await agentRequests["agents.save"]!({ agent }) as { id: string };
		await f.refresh();
		return id;
	};
	const remove = async (id: string) => { await agentRequests["agents.delete"]!({ id }); await f.refresh(); };
	const conversation = (agentId: string, extra: Partial<Meta> = {}): Meta => ({ title: "Old", createdAt: 1_000, updatedAt: 1_000, access: "ask", agentId, ...extra });
	const schedule = (id: string, agentId: string) => ({
		id, title: "Old", agentId, prompt: "Go", repeat: { kind: "daily" as const, hour: 9, minute: 0 }, enabled: false,
		nextRunAt: null, lastRunAt: null, lastConversationId: null, pending: null, createdAt: 1_000,
	});
	const idsOf = (taken: string[]) => starterAgents(5, new Set(taken)).map(({ id, delegates }) => [id, delegates]);
	assert.deepEqual(idsOf([]), [["atlas", ["scout", "forge"]], ["forge", []], ["scout", []]]);
	assert.deepEqual(idsOf(["forge", "forge-2"]), [["atlas", ["scout", "forge-3"]], ["forge-3", []], ["scout", []]]);

	// While any agent is there, nothing is made or changed.
	const before = await stored();
	assert.deepEqual(await made(), []);
	assert.deepEqual(await stored(), before);

	// A first launch, no list and nothing naming a starter's id: their own ids, once. An edit keeps its id.
	await f.dropAgents();
	assert.deepEqual(await made(), [["atlas", ["scout", "forge"]], ["forge", []], ["scout", []]]);
	await f.refresh();
	const first = agents["atlas"]!.incarnation!;
	assert.ok(uuid.test(first));
	assert.deepEqual(await made(), [], "made once");
	assert.equal(await save({ id: "atlas", name: "Atlas", description: "Edited" }), "atlas");
	assert.equal(agents["atlas"]!.description, "Edited");

	// Atlas's conversation and Forge's schedule, then every template deleted. Two deletes at once of the last two each
	// see another left; the commit keeps one.
	await f.commit(async (tx) => {
		(await tx.doc(Library)).conversations["7"] = conversation("atlas");
		(await tx.doc(Schedules)).schedules["s-forge"] = schedule("s-forge", "forge");
	});
	const work = await kept();
	await remove("atlas");
	const race = await Promise.allSettled([remove("forge"), remove("scout")]);
	await f.refresh();
	const refused = race.filter((outcome) => outcome.status === "rejected");
	assert.equal(refused.length, 1);
	assert.match(String((refused[0] as PromiseRejectedResult).reason), /Keep at least one agent/);
	const [last] = Object.keys(agents);
	assert.deepEqual([Object.keys(agents).length, (await stored()).retired], [1, ["atlas", last === "forge" ? "scout" : "forge"]]);
	// The last gone too and retired, as two deletes at once could leave the list before that check: the starters made at
	// the next start take none of the ids retired, and the work stays as it was, naming its own id, readable, run as no one.
	await f.commit(async (tx) => {
		const doc = await tx.doc(Agents);
		delete doc.agents[last!];
		doc.retired!.push(last!);
	});
	assert.deepEqual(await made(), [["atlas-2", ["scout-2", "forge-2"]], ["forge-2", []], ["scout-2", []]]);
	await f.refresh();
	assert.deepEqual(await kept(), work, "no conversation or schedule is moved, started or held");
	assert.equal(agentOf(work[0]["7"], agents), undefined);
	assert.equal(agents[scheduleRunsAs(work[1]["s-forge"]!, agents, () => false)], undefined);
	assert.notEqual(agents["atlas-2"]!.incarnation, first);

	// The list lost, its record of retired ids with it: what is kept still names ids no record now accounts for, a
	// deleted conversation and notes too, and each is passed by. An id nothing names any more is free: nothing kept is
	// taken over by it.
	await f.commit(async (tx) => {
		(await tx.doc(Library)).conversations["8"] = conversation("atlas-2", { deleted: true });
		(await tx.doc(Memory)).agents["forge-2"] = { enabled: true, notes: [], next: 1 };
	});
	const named = await kept();
	await f.dropAgents();
	assert.deepEqual(await made(), [["atlas-3", ["scout", "forge-3"]], ["forge-3", []], ["scout", []]]);
	await f.refresh();
	assert.deepEqual(await kept(), named);
	assert.deepEqual([agentOf(named[0]["7"], agents), agentOf(named[0]["8"], agents)], [undefined, undefined]);
	assert.equal(await save({ id: "atlas-3", name: "Atlas", description: "Edited" }), "atlas-3", "an edit keeps its id");
	assert.equal(await save({ name: "Helper" }), "helper", "a new template's name nothing names keeps its slug");
});

test("a profile that carries another agent's incarnation, which carrying over no longer makes, is given its own as it first records anything", async (t) => {
	const f = await fixture(t);
	await f.setProfile(copy, [{ name: A, set: false }], leadIncarnation, 2);
	await f.bind([A]);
	assert.equal(await copyAgentValues(lead, copy, [A]), true);
	await f.refresh();
	assert.ok(uuid.test(agents[copy]!.incarnation!) && agents[copy]!.incarnation !== leadIncarnation);
	assert.equal(agents[lead]!.incarnation, leadIncarnation);
	assert.deepEqual(await agentVariables(1), { [A]: a, [B]: b }, "the original keeps its own");
	const { [markerKey]: _, ...copied } = f.items.get((await f.accountOf(copy))!)!;
	assert.deepEqual(copied, { [A]: a });
});

// #1756, the owner's decision: an item named by the id alone that this database does not prove is left exactly as it is,
// and the names it held are shown as not set, for the person to set again: on an upgrade with no restore too.
const unproven: Record<string, () => { item: Record<string, unknown>; stamp?: StampEntry }> = {
	"no stamp": () => ({ item: { [A]: a, [B]: b } }),
	"a marker but no stamp": () => ({ item: stamped({ [A]: a, [B]: b }, {}).item }),
	"another history's stamp": () => ({ item: stamped({ [A]: a, [B]: b }, {}).item, stamp: stamped({ [A]: a, [B]: b }, { [A]: true, [B]: true, [U]: false }).stamp }),
	"a seal its values no longer match": () => {
		const proven = stamped({ [A]: a, [B]: b }, { [A]: true, [B]: true, [U]: false });
		return { item: { ...proven.item, [A]: replacement }, stamp: proven.stamp };
	},
};
for (const [snapshot, make] of Object.entries(unproven)) test(`an item named by the id with ${snapshot} is never given, stamped, moved or removed; its names are set again`, async (t) => {
	const { item, stamp } = make();
	const f = await fixture(t, profile, structuredClone(item), stamp ? { stamp } : {});
	assert.deepEqual(agents[lead]!.variables, [{ name: A, set: false }, { name: B, set: false }, { name: U, set: false }], "shown as not set at startup");
	assert.deepEqual(await agentVariables(1), {});
	assert.equal(await f.prepare([A]), undefined, "a first preparation stamps an item of its own, never this one");
	assert.equal(f.owned().length, 1);
	const fresh = await f.prepare([A, U]);
	assert.ok(fresh?.get(A) && fresh.get(A)!.value === undefined, "and is given none of its values");
	await f.request("set", A, replacement);
	assert.deepEqual(agents[lead]!.variables!.map(({ set }) => set), [true, false, false], "only what was set again");
	assert.deepEqual(await agentVariables(1), { [A]: replacement });
	assert.equal((await f.prepare([A]))?.get(A)?.value, replacement);
	await f.dup(); await f.refresh();
	await f.bind([A, B]);
	await copyAgentValues(lead, copy, [A, B]);
	assert.deepEqual(f.items.get((await f.accountOf(copy))!), { [A]: replacement }, "a copy takes only what its source may be given");
	await f.restart();
	assert.deepEqual(await agentVariables(1), { [A]: replacement });
	await f.setProfile(lead, undefined); await f.forget(lead);
	assert.equal(await f.accountOf(lead), undefined);
	assert.deepEqual(f.items.get(legacy), item, "left exactly as it was, its agent deleted too");
	assert.deepEqual(f.calls.filter((call) => call.endsWith(` ${legacy}`) && (call !== `read ${legacy}` || !stamp)), [], "never written or removed, and with no stamp never read");
});

test("a proven item named by the id stays usable with its revisions; proven in part, a change moves what it proves to an item of the agent's own and leaves it as it is", async (t) => {
	const proven = stamped({ [A]: a, [B]: b }, { [A]: true, [U]: false }); // B's mark is not in the stamp.
	const f = await fixture(t, profile, structuredClone(proven.item), { stamp: proven.stamp });
	const rA = proven.stamp.names[A]!.revision, rU = proven.stamp.names[U]!.revision;
	assert.deepEqual(agents[lead]!.variables!.map(({ set }) => set), [true, false, false], "only the name it does not prove is set again");
	assert.deepEqual(await f.read([A, U]), new Map([[A, rA], [U, rU]]), "a binding made before keeps its revisions");
	assert.deepEqual(await f.prepare([A, U]), new Map([[A, { revision: rA, value: a }], [U, { revision: rU, value: undefined }]]), "proven at once, with no repair");
	assert.deepEqual(f.now([A, U]), new Map([[A, rA], [U, rU]]));
	assert.deepEqual(await agentVariables(1), { [A]: a });
	const marks = await f.stamp();
	f.calls.length = 0;
	assert.equal(await f.prepare([B]), undefined, "never made proven by a repair");
	assert.deepEqual(await f.stamp(), marks);
	assert.deepEqual(f.calls, [`read ${legacy}`]);
	await f.request("set", B, replacement);
	const [mine, ...more] = f.owned();
	assert.ok(mine && more.length === 0, "B's value there is not proven: what is, and the change, move to an item of its own");
	const { [markerKey]: _, ...moved } = f.items.get(mine)!;
	assert.deepEqual(moved, { [A]: a, [B]: replacement });
	assert.deepEqual(f.items.get(legacy), proven.item, "the item named by the id is left exactly as it was");
	const both = await f.prepare([A, B]);
	assert.deepEqual(both?.get(A), { revision: rA, value: a });
	assert.equal(both?.get(B)?.value, replacement);
	await f.restart();
	assert.deepEqual(await agentVariables(1), { [A]: a, [B]: replacement });
	await f.setProfile(lead, undefined); await f.forget(lead);
	assert.deepEqual(f.owned(), [], "its own item goes with it");
	assert.deepEqual(f.items.get(legacy), proven.item, "and the one proven in part stays as it is");
	assert.deepEqual(f.calls.filter((call) => call === `write ${legacy}` || call === `delete ${legacy}`), []);
});

// #1756: an item named by the id that its stamp proves in part may hold another history's values beside the agent's. It
// is never rewritten or removed: a change moves what it proves into an item of the agent's own, and a move that fails
// puts the agent back on it, as it was.
const X = "UNVERIFIED", unverified = "stand-in-unverified-secret";
const mixed = () => stamped({ [A]: a, [B]: b, [X]: unverified }, { [A]: true, [B]: true, [U]: false });
for (const failure of ["refused before it is stored", "lost after it is stored"] as const) {
	test(`a change to an item named by the id proven in part moves what it proves; a failed move loses nothing (${failure})`, async (t) => {
		const proven = mixed(), rA = proven.stamp.names[A]!.revision, rB = proven.stamp.names[B]!.revision;
		const f = await fixture(t, [...profile, { name: X, set: true }], structuredClone(proven.item), { stamp: proven.stamp });
		const sets = () => agents[lead]!.variables!.filter(({ set }) => set).map(({ name }) => name);
		assert.deepEqual(sets(), [A, B], "the name it does not prove is shown as not set");
		const logged = f.logs.length; // Startup's line for that name.
		const fail = () => {
			if (failure === "refused before it is stored") f.store.beforeWrite = async () => { throw new Error("stand-in refused the write"); };
			else f.store.afterWrite = async () => { throw new Error("stand-in lost completion after storing the item"); };
		};
		const heal = () => { f.store.beforeWrite = f.store.afterWrite = async () => {}; };
		fail();
		try { await assert.rejects(f.request("set", U, replacement), /stand-in/); } finally { heal(); }
		await f.refresh();
		assert.deepEqual(f.items.get(legacy), proven.item, "never rewritten");
		assert.deepEqual(f.owned(), [], "what the failed move wrote is gone");
		assert.equal(await f.accountOf(lead), undefined);
		assert.deepEqual((await f.stamp())?.agents[lead], proven.stamp, "back on the stamp that proves it");
		assert.deepEqual(await agentVariables(1), { [A]: a, [B]: b }, "nothing proven is hidden");
		assert.deepEqual(await f.prepare([A, B]), new Map([[A, { revision: rA, value: a }], [B, { revision: rB, value: b }]]));
		// A removal that fails still takes the name off: its value is given to nothing.
		fail();
		try { await assert.rejects(f.request("remove", B), /stand-in/); } finally { heal(); }
		await f.refresh();
		assert.deepEqual(sets(), [A]);
		assert.deepEqual(await agentVariables(1), { [A]: a });
		assert.deepEqual(f.items.get(legacy), proven.item);
		assert.equal(f.logs.length, logged, "both undone, with nothing to say");
		// Tried again, it moves.
		await f.request("set", U, replacement);
		const [mine, ...more] = f.owned();
		assert.ok(mine && more.length === 0);
		const { [markerKey]: _, ...moved } = f.items.get(mine)!;
		assert.deepEqual(moved, { [A]: a, [U]: replacement }, "what it proves and the change; nothing unverified");
		assert.deepEqual(f.items.get(legacy), proven.item);
		const after = await f.prepare([A, U]);
		assert.deepEqual(after?.get(A), { revision: rA, value: a }, "its revision kept");
		assert.equal(after?.get(U)?.value, replacement);
		await f.restart();
		assert.deepEqual(await agentVariables(1), { [A]: a, [U]: replacement });
		assert.deepEqual(sets(), [A, U]);
		assert.deepEqual(f.items.get(legacy), proven.item);
		await f.setProfile(lead, undefined); await f.forget(lead);
		assert.deepEqual(f.owned(), []);
		assert.deepEqual(f.items.get(legacy), proven.item, "left as it was, its agent deleted too");
		assert.deepEqual(f.calls.filter((call) => call === `write ${legacy}` || call === `delete ${legacy}`), []);
	});
}

test("a change to an item named by the id proven whole moves it too; a failure or a stop part way loses nothing", async (t) => {
	const proven = stamped({ [A]: a, [B]: b }, { [A]: true, [B]: true, [U]: false });
	const f = await fixture(t, profile, structuredClone(proven.item), { stamp: proven.stamp });
	const rA = proven.stamp.names[A]!.revision, rB = proven.stamp.names[B]!.revision;
	const intact = async () => {
		assert.deepEqual(f.items.get(legacy), proven.item, "never rewritten");
		assert.deepEqual((await f.stamp())?.agents[lead], proven.stamp, "still on the stamp that proves it");
		assert.equal(await f.accountOf(lead), undefined);
		assert.deepEqual(agents[lead]!.variables!.map(({ set }) => set), [true, true, false]);
		assert.deepEqual(await agentVariables(1), { [A]: a, [B]: b }, "no name withheld");
		assert.deepEqual(await f.prepare([A, B]), new Map([[A, { revision: rA, value: a }], [B, { revision: rB, value: b }]]));
		assert.deepEqual([f.owned(), await f.retired()], [[], []]);
	};
	f.store.beforeWrite = async () => { throw new Error("stand-in refused the write"); };
	try { await assert.rejects(f.request("set", U, replacement), /refused the write/); } finally { f.store.beforeWrite = async () => {}; }
	await f.refresh();
	await intact();
	// Stopped once the new item is stored, before the agent is moved to it.
	f.store.afterWrite = () => new Promise(() => {});
	void f.request("set", U, replacement);
	while (f.owned().length === 0) await setImmediate();
	f.store.afterWrite = async () => {};
	await f.restart();
	await f.prepare([], lead); // After the start's clean-up, on its gate.
	await intact();
	await f.request("set", U, replacement);
	const [mine, ...more] = f.owned();
	assert.ok(mine && more.length === 0);
	const { [markerKey]: _, ...moved } = f.items.get(mine)!;
	assert.deepEqual(moved, { [A]: a, [B]: b, [U]: replacement });
	const after = await f.prepare([A, B, U]);
	assert.deepEqual([after?.get(A), after?.get(B), after?.get(U)?.value], [{ revision: rA, value: a }, { revision: rB, value: b }, replacement]);
	assert.equal(f.items.has(legacy), false, "proven whole, the item moved from goes once the move is taken up");
	assert.deepEqual(await f.retired(), []);
	assert.deepEqual(f.calls.filter((call) => call === `write ${legacy}` || call === `delete ${legacy}`), [`delete ${legacy}`], "never rewritten");
});

// The commit that takes a moved item up can be stored and still answer with an error: what is stored decides, and the item
// an agent holds is never removed; when what is stored cannot be read then, nothing is, until the next start reads it.
for (const after of ["read", "unreadable"] as const) {
	test(`a move's commit stored that answers with an error keeps the agent on its new item (what is stored then ${after})`, async (t) => {
		const proven = stamped({ [A]: a, [B]: b }, { [A]: true, [B]: true, [U]: false });
		const f = await fixture(t, profile, structuredClone(proven.item), { stamp: proven.stamp });
		const rA = proven.stamp.names[A]!.revision;
		f.store.afterCommit = async () => {
			if ((await f.owners())[lead] === undefined) return;
			f.store.afterCommit = async () => {};
			if (after === "unreadable") f.store.failSnapshots = true;
			throw new Error("stand-in lost the commit's answer");
		};
		try {
			if (after === "read") await f.request("set", U, replacement);
			else await assert.rejects(f.request("set", U, replacement), /lost the commit's answer/);
		} finally { f.store.failSnapshots = false; f.store.afterCommit = async () => {}; }
		await f.refresh();
		const mine = (await f.accountOf(lead))!;
		const held = async () => {
			assert.deepEqual(f.owned(), [mine], "the item it was moved to is kept");
			assert.ok(uuid.test(agents[lead]!.incarnation!), "a profile an engine before #1756 made is given an incarnation as it moves");
			const { [markerKey]: _, ...moved } = f.items.get(mine)!;
			assert.deepEqual(moved, { [A]: a, [B]: b, [U]: replacement });
			assert.deepEqual(await agentVariables(1), { [A]: a, [B]: b, [U]: replacement });
			assert.deepEqual((await f.prepare([A, U]))?.get(A), { revision: rA, value: a }, "its revision kept");
		};
		await held();
		if (after === "unreadable") {
			assert.deepEqual(f.items.get(legacy), proven.item, "nothing removed while it could not tell");
			assert.equal((await f.retired()).length, 1);
			await f.restart();
			await f.prepare([], lead); // After the start's clean-up, on its gate.
			await held();
		}
		assert.equal(f.items.has(legacy), false, "proven whole, the item moved from goes");
		assert.deepEqual(await f.retired(), []);
	});
}

test("a retired record of an identity an agent holds removes only the record", async (t) => {
	const f = await fixture(t);
	assert.equal((await f.owners())[lead], leadOwner);
	await f.retire({ id: lead, owner: leadOwner }); // As a record left beside the identity the agent took up.
	await f.restart();
	await f.prepare([], lead);
	assert.deepEqual(await f.retired(), []);
	assert.deepEqual(f.items.get(account), { [A]: a, [B]: b }, "never removed");
	assert.deepEqual(await agentVariables(1), { [A]: a, [B]: b });
});

test("deleting an agent whose item named by its id is proven in part leaves that item as it is", async (t) => {
	const proven = mixed();
	const f = await fixture(t, profile, structuredClone(proven.item), { stamp: proven.stamp });
	assert.deepEqual(await agentVariables(1), { [A]: a, [B]: b });
	await f.setProfile(lead, undefined); await f.forget(lead);
	assert.deepEqual(f.items.get(legacy), proven.item);
	assert.equal((await f.stamp())?.agents[lead], undefined);
});

for (const kind of ["proven whole", "proven in part"] as const) {
	test(`a stamp whose agent was deleted without its clean-up is retired at startup; the next agent of the id never changes or removes the item (${kind})`, async (t) => {
		const f = await fixture(t), third = "third", item = variablesAccount(third), newer = "stand-in-newer-agent-secret";
		const proven = stamped(kind === "proven whole" ? { [A]: a } : { [A]: a, [X]: unverified }, { [A]: true, [U]: false });
		f.items.set(item, structuredClone(proven.item));
		await f.setProfile(third, [{ name: A, set: true }, { name: U, set: false }], null); // As an engine before #1756 made it.
		await f.putStamp(third, proven.stamp);
		await f.restart();
		assert.equal((await f.prepare([A], third))?.get(A)?.value, a, "its own, proven");
		await f.setProfile(third, undefined); // The delete's commit; the engine stopped before its clean-up.
		await f.restart();
		await f.prepare([], third); // After what startup queued on its gate.
		assert.equal((await f.stamp())?.agents[third], undefined, "the stamp is retired");
		if (kind === "proven whole") assert.equal(f.items.has(item), false, "removed, as its deletion would have");
		else assert.deepEqual(f.items.get(item), proven.item, "proven in part: left as it is");
		const left = structuredClone(f.items.get(item));
		f.calls.length = 0;
		// A new agent of the id, its profile marking U as the old stamp did.
		await f.setProfile(third, [{ name: U, set: false }]);
		await f.request("set", A, newer, third);
		const mine = (await f.accountOf(third))!;
		assert.equal(f.items.get(mine)?.[A], newer);
		assert.equal((await f.prepare([A], third))?.get(A)?.value, undefined, "a first preparation repairs");
		assert.equal((await f.prepare([A], third))?.get(A)?.value, newer);
		await f.setProfile(third, undefined); await f.forget(third);
		assert.equal(f.items.has(mine), false);
		assert.deepEqual(f.items.get(item), left);
		assert.deepEqual(f.calls.filter((call) => call.endsWith(` ${item}`)), [], "never read, written or removed");
	});
}

test("a queued copy taken again never overwrites a value the person set on the copy meanwhile", async (t) => {
	const f = await fixture(t);
	await f.dup(); await f.refresh();
	await f.bind([A, B]);
	f.store.beforeWrite = async () => { throw new Error("stand-in refused the write"); };
	try { await assert.rejects(copyAgentValues(lead, copy, [A, B]), /refused the write/); } finally { f.store.beforeWrite = async () => {}; }
	await f.request("set", A, replacement, copy);
	assert.equal(await copyAgentValues(lead, copy, [A, B]), true);
	await f.refresh();
	const { [markerKey]: _, ...values } = f.items.get((await f.accountOf(copy))!)!;
	assert.deepEqual(values, { [A]: replacement, [B]: b });
	assert.deepEqual(agents[copy]!.variables!.map(({ set }) => set), [true, true, false]);
});

test("an agent of the same id in another history keeps its own item, and neither history is given the other's values", async (t) => {
	const proven = stamped({ [A]: a, [B]: b }, { [A]: true, [B]: true, [U]: false }), other = "stand-in-other-history-secret";
	const f = await fixture(t, profile, structuredClone(proven.item), { stamp: proven.stamp });
	const folder = join(f.home, "backups");
	mkdirSync(folder);
	const first = await createBackup(f.home, folder);
	// A database that never knew that agent, with one of the same id, its profile marked set.
	await f.dropStamp(); await f.setProfile(lead, [{ name: A, set: true }]);
	await f.restart();
	assert.deepEqual(await agentVariables(1), {}, "a mark in a profile proves nothing");
	assert.deepEqual(agents[lead]!.variables, [{ name: A, set: false }]);
	await f.request("set", A, other);
	const [theirs, ...more] = f.owned();
	assert.ok(theirs && more.length === 0);
	assert.deepEqual(await agentVariables(1), { [A]: other });
	assert.deepEqual(f.items.get(legacy), proven.item);
	await f.restart(() => restoreBackup(f.home, first));
	assert.deepEqual(await agentVariables(1), { [A]: a, [B]: b }, "the first history's own, proven");
	await f.setProfile(lead, undefined); await f.forget(lead);
	assert.equal(f.items.has(legacy), false);
	assert.equal(f.items.get(theirs)?.[A], other, "the other history's value is kept");
});

test("a copy cut off after its item is written leaves the source's values, and a queued copy taken again ends in the copy's own item", async (t) => {
	const names = [{ name: A, set: true }, { name: U, set: false }], proven = stamped({ [A]: a }, { [A]: true, [U]: false });
	const f = await fixture(t, names, structuredClone(proven.item), { stamp: proven.stamp });
	const cutOff = async () => {
		f.store.afterWrite = async () => { throw new Error("stand-in lost completion after storing the item"); };
		try { await assert.rejects(copyAgentValues(lead, copy, [A]), /lost completion/); } finally { f.store.afterWrite = async () => {}; }
		await f.refresh();
		assert.equal(agents[copy]!.variables![0]!.set, false);
		return (await f.accountOf(copy))!;
	};
	await f.dup(); await f.refresh();
	await f.bind([A]);
	const cut = await cutOff();
	assert.equal(f.items.get(cut)?.[A], a);
	await f.setProfile(copy, undefined); await f.forget(copy);
	assert.equal(f.items.has(cut), false, "deleting the copy removes its own item alone");
	assert.deepEqual(f.items.get(legacy), proven.item);
	assert.deepEqual(await agentVariables(1), { [A]: a });
	// Another agent of the copy's id, as carrying over makes a copy: the queue was the deleted copy's, and went with it.
	await f.setProfile(copy, [{ name: A, set: false }], null);
	f.calls.length = 0;
	assert.equal(await copyAgentValues(lead, copy, [A]), false, "the deleted copy's queue gives the next agent of its id nothing");
	assert.deepEqual(f.calls, [], "and reads nothing");
	await f.bind([A]); // Queued for this one, in a commit of its own.
	const again = await cutOff();
	assert.notEqual(again, cut);
	await f.restart();
	await copyAgentValues(lead, copy, [A]); await f.refresh(); // As carrying over takes a queued copy again at a start.
	assert.equal(await f.accountOf(copy), again);
	assert.deepEqual(f.items.get(again), { [A]: a });
	assert.equal(agents[copy]!.variables![0]!.set, true);
	assert.deepEqual(f.items.get(legacy), proven.item);
});

// #1756: a template's id is its name's slug, so the agent a copy carrying over made was made from can be deleted, and
// another given its id, before the queue copies the values. The commit that queues the copy binds it to the agent it was
// made from (`bindCopySource`): its identity, or the revisions its stamp proves of an item named by its id.
const sources = ["own item", "proven item named by the id"] as const;
const marks = () => agents[copy]!.variables!.map(({ set }) => set);

for (const kind of sources) test(`a queued copy takes the values of the agent it was made from, again after a failed try (${kind})`, async (t) => {
	const f = await older(t, kind);
	await f.dup(); await f.refresh();
	f.calls.length = 0;
	await f.bind([A, B]);
	assert.deepEqual(f.calls, [], "binding reads no item");
	const write = f.objects.write;
	f.objects.write = async (key) => { throw new Error(`stand-in refused ${key}`); };
	try {
		await assert.rejects(copyAgentValues(lead, copy, [A, B]), (error: Error) => /stand-in refused its Keychain item/.test(error.message) && !error.message.includes("variables/owner/"));
	} finally { f.objects.write = write; }
	await f.refresh();
	assert.deepEqual(marks(), [false, false, false]);
	assert.equal(await copyAgentValues(lead, copy, [A, B]), true, "an ordinary retry");
	await f.refresh();
	assert.deepEqual(marks(), [true, true, false]);
	assert.deepEqual(f.items.get((await f.accountOf(copy))!), { [A]: a, [B]: b });
	assert.equal(await f.accountOf(lead), kind === "own item" ? account : undefined);
	const event = JSON.stringify(agentsEvent());
	assert.ok(!event.includes(leadOwner) && f.owned().every((key) => !event.includes(key.slice("variables/owner/".length))), "no identity is sent");
	// Another copy queued as an engine before #1756 queued it takes nothing, and changes nothing of this one.
	await f.setProfile("other", [{ name: A, set: false }]);
	assert.equal(await copyAgentValues(lead, "other", [A]), false);
	assert.equal(await f.accountOf("other"), undefined);
	await f.unbind(); // As the commit that takes it off the queue.
	assert.equal(await copyAgentValues(lead, copy, [A, B]), false);
	await f.refresh();
	assert.deepEqual(marks(), [true, true, false]);
});

for (const kind of sources) for (const when of ["before its first try", "after a failed try", "across a restart"] as const) {
	test(`a queued copy takes nothing once another agent is given its source's id (${kind}, ${when})`, async (t) => {
		const f = await older(t, kind), newer = "stand-in-newer-agent-secret";
		await f.dup(); await f.refresh();
		await f.bind([A, B]);
		if (when === "after a failed try") {
			f.store.beforeWrite = async () => { throw new Error("stand-in refused the write"); };
			try { await assert.rejects(copyAgentValues(lead, copy, [A, B]), /refused the write/); } finally { f.store.beforeWrite = async () => {}; }
		}
		await f.setProfile(lead, undefined); await f.forget(lead);
		await f.setProfile(lead, [{ name: A, set: false }, { name: B, set: false }]);
		await f.request("set", A, newer); await f.request("set", B, newer);
		const theirs = (await f.accountOf(lead))!;
		assert.ok(theirs && theirs !== account);
		if (when === "across a restart") await f.restart();
		const copyBefore = JSON.stringify(f.items.get((await f.accountOf(copy)) ?? ""));
		f.calls.length = 0;
		assert.equal(await copyAgentValues(lead, copy, [A, B]), false);
		assert.deepEqual(f.calls, [], "nothing of either agent read, and nothing written");
		await f.refresh();
		assert.deepEqual(marks(), [false, false, false], "left for the person to set");
		assert.equal(JSON.stringify(f.items.get((await f.accountOf(copy)) ?? "")), copyBefore);
		assert.deepEqual(f.items.get(theirs), { [A]: newer, [B]: newer }, "the newer agent's values are kept");
		assert.equal([...f.items.values()].filter((item) => item[A] === newer).length, 1, "and are nowhere else");
		assert.equal(await copyAgentValues(lead, copy, [A, B]), false, "final: the same answer again");
		assert.deepEqual(f.logs, []);
	});
}

// The first change to the source moves its values, with their revisions, to an item of its own: what the copy was queued
// with is still copied, by its revision, and nothing set again since or of another agent given its id.
for (const since of ["another name set again", "the name set again", "another agent given its id"] as const) {
	test(`a copy queued with its source's proven revisions takes only the names whose revision is still that (${since})`, async (t) => {
		const proven = stamped({ [A]: a, [B]: b }, { [A]: true, [B]: true, [U]: false });
		const f = await fixture(t, profile, structuredClone(proven.item), { stamp: proven.stamp });
		await f.dup(); await f.refresh();
		await f.bind([A, B]);
		if (since === "the name set again") await f.request("set", A, a); // The same value: still not the one queued.
		else await f.request("set", B, replacement);
		assert.ok(await f.accountOf(lead), "moved to an item of its own");
		if (since === "another agent given its id") {
			await f.remove(lead); await f.forget(lead);
			await f.setProfile(lead, []);
			await f.request("set", A, a); await f.request("set", B, b);
		}
		const expected: Record<string, string> = since === "another name set again" ? { [A]: a } : since === "the name set again" ? { [B]: b } : {};
		assert.equal(await copyAgentValues(lead, copy, [A, B]), since !== "another agent given its id");
		await f.refresh();
		assert.deepEqual(marks(), [A in expected, B in expected, false]);
		const { [markerKey]: _, ...values } = f.items.get((await f.accountOf(copy)) ?? "") ?? {};
		assert.deepEqual(values, expected);
		assert.equal(f.items.has(legacy), false, "proven whole: removed once moved from");
	});
}

test("a copy queued by an engine before #1756 takes nothing; its names are set by hand without unlocking another", async (t) => {
	const f = await fixture(t);
	await f.dup(); await f.refresh();
	// Cut off once after the copy's own item was written: a value in its item, its name not set.
	await f.bind([A]);
	f.store.afterWrite = async () => { throw new Error("stand-in lost completion after storing the item"); };
	try { await assert.rejects(copyAgentValues(lead, copy, [A]), /lost completion/); } finally { f.store.afterWrite = async () => {}; }
	await f.unbind();
	const mine = (await f.accountOf(copy))!;
	assert.equal(f.items.get(mine)?.[A], a);
	f.calls.length = 0;
	assert.equal(await copyAgentValues(lead, copy, [A, B]), false);
	assert.deepEqual(f.calls, [], "no item read");
	await f.refresh();
	assert.deepEqual(marks(), [false, false, false]);
	await f.request("set", B, replacement, copy);
	assert.deepEqual(marks(), [false, true, false], "only the name set again");
	await f.prepare([A, B], copy); // A first preparation stamps the copy's item.
	const prepared = await f.prepare([A, B], copy);
	assert.deepEqual([prepared?.get(A)?.value, prepared?.get(B)?.value], [undefined, replacement]);
	assert.deepEqual(f.items.get(account), { [A]: a, [B]: b }, "its source's values as they were");
});

// #1756: the copy's own id is a slug a new agent's name can make too, so the copy can be deleted, and another agent given
// its id, before the queue copies its values. The commit that queues it gives the copy a private incarnation of its own and
// binds the queue to it; the copy's delete takes the queue with it. The other agent is as alike the copy as can be: its id,
// name, time of making and names, with an incarnation of its own or none, as carrying over makes a copy.
const copyMarks = () => [{ name: A, set: false }, { name: B, set: false }, { name: U, set: false }];
const copyIncarnation = (f: Awaited<ReturnType<typeof fixture>>) => f.refresh().then(() => agents[copy]!.incarnation);
/** Nothing of the source written or bound for the agent that holds the copy's id now: its names left for the person. */
async function copiedNothing(f: Awaited<ReturnType<typeof fixture>>) {
	await f.refresh();
	assert.deepEqual(marks(), [false, false, false], "its names left for the person to set");
	assert.equal(await f.accountOf(copy), undefined, "no item minted for it");
	assert.equal((await f.bindings())[copy], undefined, "nothing bound to it");
	assert.ok([...f.items.values()].every((item) => item === f.items.get(account) || (item[A] !== a && item[B] !== b)), "the source's values nowhere but its own item");
}

for (const how of ["its delete", "a delete that asked no hook"] as const) for (const made of ["an incarnation of its own", "none"] as const) {
	test(`a queued copy deleted, and its id given to another agent with ${made} (${how}), takes nothing, and reads nothing of its source`, async (t) => {
		const f = await fixture(t);
		await f.dup(); await f.refresh();
		assert.equal(agents[copy]!.incarnation, undefined, "as carrying over makes a copy");
		await f.bind([A, B]);
		const queuedFor = await copyIncarnation(f);
		assert.ok(uuid.test(queuedFor!) && queuedFor !== leadIncarnation, "given a private incarnation of its own as it is queued");
		assert.ok(!JSON.stringify(agentsEvent()).includes("incarnation"), "never sent");
		if (how === "its delete") { await f.remove(copy); await f.forget(copy); } else await f.lose(copy);
		await f.setProfile(copy, copyMarks(), made === "none" ? null : randomUUID(), 2);
		f.calls.length = 0;
		assert.equal(await copyAgentValues(lead, copy, [A, B]), false, "nothing taken");
		assert.equal(await copyAgentValues(lead, copy, [A, B]), false, "final: the same answer again");
		assert.deepEqual(f.calls, [], "nothing of either agent read, and nothing written");
		await copiedNothing(f);
		assert.deepEqual(f.logs, []);
	});
}

for (const when of ["waits for its source's gate", "reads its source's values"] as const) for (const meanwhile of ["nothing changes", "the copy is deleted and its id given to another agent"] as const) {
	test(`a queued copy that ${when} as ${meanwhile} writes only to the copy it was queued for`, async (t) => {
		const f = await fixture(t);
		const reading = when === "reads its source's values";
		// Started on a Keychain that answered nothing, so the source's item is read for the copy, not taken from what is kept.
		if (reading) {
			f.store.beforeRead = async () => { throw new Error("stand-in read refused"); };
			try { await f.restart(); } finally { f.store.beforeRead = async () => {}; }
		}
		await f.dup(); await f.refresh();
		await f.bind([A, B]);
		const queuedFor = await copyIncarnation(f);
		const entered = latch(), release = latch();
		const hold = async () => { f.store.beforeWrite = f.store.beforeRead = async () => {}; entered.resolve(); await release.promise; };
		let ahead: Promise<string> | undefined, copying: Promise<boolean>;
		if (reading) {
			f.store.beforeRead = hold;
			copying = copyAgentValues(lead, copy, [A, B]);
			await entered.promise;
		} else {
			// A change of the source's own ahead of it on the source's gate, held as it writes.
			f.store.beforeWrite = hold;
			ahead = f.request("set", U, replacement);
			await entered.promise;
			copying = copyAgentValues(lead, copy, [A, B]);
			await setImmediate();
		}
		try {
			if (meanwhile !== "nothing changes") {
				await f.remove(copy); await f.forget(copy);
				await f.setProfile(copy, copyMarks(), randomUUID(), 2);
			}
		} finally { release.resolve(); }
		if (ahead) assert.equal(await ahead, "{}");
		if (meanwhile === "nothing changes") {
			assert.equal(await copying, true);
			await f.refresh();
			assert.deepEqual(marks(), [true, true, false]);
			assert.deepEqual(f.items.get((await f.accountOf(copy))!), { [A]: a, [B]: b });
			assert.equal(agents[copy]!.incarnation, queuedFor, "the copy it was queued for");
			assert.equal((await f.bindings())[copy], queuedFor);
		} else {
			assert.equal(await copying, false, "nothing taken");
			await copiedNothing(f);
		}
		assert.ok(!JSON.stringify(f.logs).includes(queuedFor!) && !JSON.stringify(agentsEvent()).includes(queuedFor!), "its incarnation never said");
	});
}

test("a refused queue binds nothing; a refused delete keeps the queue; a try that fails as it writes is taken again, across a restart, to that copy alone", async (t) => {
	const f = await fixture(t);
	await f.dup(); await f.refresh();
	await assert.rejects(f.bindRefused([A, B]), /refused the queue/);
	assert.equal(await copyIncarnation(f), undefined, "no incarnation given by a commit refused");
	f.calls.length = 0;
	assert.equal(await copyAgentValues(lead, copy, [A, B]), false, "nor anything recorded");
	assert.deepEqual(f.calls, []);
	await f.bind([A, B]);
	const queuedFor = await copyIncarnation(f);
	assert.ok(uuid.test(queuedFor!));
	await assert.rejects(f.remove(copy, true), /refused the delete/);
	assert.equal(await copyIncarnation(f), queuedFor, "a refused delete changes nothing of it");
	f.store.beforeWrite = async () => { throw new Error("stand-in refused the write"); };
	try { await assert.rejects(copyAgentValues(lead, copy, [A, B]), /refused the write/); } finally { f.store.beforeWrite = async () => {}; }
	await f.refresh();
	assert.deepEqual(marks(), [false, false, false]);
	await f.restart();
	assert.equal(await copyAgentValues(lead, copy, [A, B]), true, "the same copy, taken again");
	await f.refresh();
	assert.deepEqual(marks(), [true, true, false]);
	const { [markerKey]: _, ...values } = f.items.get((await f.accountOf(copy))!)!;
	assert.deepEqual(values, { [A]: a, [B]: b });
	assert.equal(agents[copy]!.incarnation, queuedFor);
	assert.equal((await f.bindings())[copy], queuedFor);
	assert.ok(!JSON.stringify(f.logs).includes(queuedFor!) && !JSON.stringify(agentsEvent()).includes(queuedFor!), "its incarnation never said");
});

for (const record of ["no recipient, as an engine before this recorded it", "a recipient that is not an incarnation", "another agent's incarnation for its recipient"] as const) {
	test(`a queued copy recorded with ${record} takes nothing, and reads nothing`, async (t) => {
		const f = await fixture(t);
		await f.dup(); await f.refresh();
		await f.bind([A, B]);
		await f.copySource((source) => {
			if (record.startsWith("no recipient")) delete source.recipient;
			else source.recipient = record.startsWith("a recipient") ? "damaged" : leadIncarnation;
		});
		f.calls.length = 0;
		assert.equal(await copyAgentValues(lead, copy, [A, B]), false);
		assert.equal(await copyAgentValues(lead, copy, [A, B]), false, "final: the same answer again");
		assert.deepEqual(f.calls, [], "nothing read or written");
		await copiedNothing(f);
	});
}

// #1756: a change asked for an agent that is deleted, and its id given to another, before or while it is made. The other is
// made with the same name and at the very same time (its `createdAt` the first's): only its incarnation tells it apart.
const theirMarks = () => [{ name: A, set: false }, { name: B, set: false }];
async function replaceLead(f: Awaited<ReturnType<typeof fixture>>): Promise<string> {
	await f.setProfile(lead, undefined); // agents.delete's commit; its clean-up not yet run.
	const theirs = randomUUID();
	await f.setProfile(lead, theirMarks(), theirs, 1);
	return theirs;
}
/** The other agent of the id as it was made: no name of it set or cleared, nothing bound, minted or stamped for it. */
async function untouched(f: Awaited<ReturnType<typeof fixture>>, theirs: string) {
	await f.refresh();
	assert.deepEqual(agents[lead]!.variables, theirMarks());
	assert.equal(agents[lead]!.incarnation, theirs);
	assert.equal(agents[lead]!.createdAt, 1);
	assert.equal((await f.bindings())[lead], undefined, "nothing bound to it");
	assert.equal((await f.owners())[lead], undefined, "no identity minted for it");
	assert.equal((await f.stamp())?.agents[lead], undefined, "no stamp for it");
	assert.deepEqual(await agentVariables(1), {});
}

test("a set or remove asked for an agent replaced by another of its id before it reaches the gate changes nothing of the other's", async (t) => {
	const f = await fixture(t), newer = "stand-in-newer-agent-secret";
	const entered = latch(), release = latch();
	// A change ahead of them on the gate, held as it writes the first agent's own item.
	f.store.beforeWrite = async () => { entered.resolve(); await release.promise; };
	const ahead = f.request("set", U, newer);
	await entered.promise;
	const set = f.request("set", B, replacement), removal = f.request("remove", A);
	let theirs: string;
	try {
		await setImmediate();
		theirs = await replaceLead(f);
	} finally { f.store.beforeWrite = async () => {}; release.resolve(); }
	// The one ahead wrote to the first agent's own item before it was replaced, and is refused as it marks the profile.
	for (const change of [ahead, set, removal]) await assert.rejects(change, /Unknown agent: lead/);
	await untouched(f, theirs);
	assert.deepEqual(f.owned(), [account], "no item but the first agent's");
	assert.equal(f.items.get(account)?.[B], b, "the set never reached it");
	assert.equal(f.items.get(account)?.[A], a, "nor the removal");
	await f.forget(lead);
	assert.deepEqual(f.owned(), [], "the first agent's item goes with its clean-up, what was written for it too");
	// The other's own change is made as asked, into an item of its own.
	assert.equal(await f.request("set", A, replacement), "{}");
	assert.deepEqual(await agentVariables(1), { [A]: replacement });
	assert.notEqual(await f.accountOf(lead), account);
	assert.equal((await f.bindings())[lead], theirs);
});

for (const step of ["a stamped set", "a stamped removal", "a first preparation", "a move's removal"] as const) {
	test(`an agent replaced by another of its id between the reads and commits of ${step} leaves the other's alone`, async (t) => {
		const proven = stamped({ [A]: a, [B]: b }, { [A]: true, [B]: true, [U]: false });
		const moving = step === "a move's removal";
		const f = moving ? await fixture(t, profile, structuredClone(proven.item), { stamp: proven.stamp }) : await fixture(t);
		if (step.startsWith("a stamped")) { await f.prepare([A]); assert.ok(await f.prepare([A])); }
		const before = structuredClone(f.items.get(moving ? legacy : account));
		const entered = latch(), release = latch();
		// Held once its agent's records are read: as it reads the item (a set, a preparation) or writes a new one (a move).
		const hold = async () => { entered.resolve(); await release.promise; };
		if (moving) f.store.beforeWrite = hold; else f.store.beforeRead = hold;
		const change = step === "a first preparation" ? f.prepare([A]) : f.request(step.endsWith("set") ? "set" : "remove", A, step.endsWith("set") ? replacement : undefined);
		await entered.promise;
		let theirs: string;
		try { theirs = await replaceLead(f); } finally { f.store.beforeWrite = f.store.beforeRead = async () => {}; release.resolve(); }
		if (step === "a first preparation") assert.equal(await change, undefined);
		else await assert.rejects(change, /Unknown agent: lead/);
		await untouched(f, theirs);
		assert.deepEqual(f.items.get(moving ? legacy : account), before, "the first agent's item as it was");
		assert.deepEqual(f.owned(), moving ? [] : [account], "the item a move wrote goes as it is refused");
		await f.forget(lead);
		await untouched(f, theirs);
	});
}

test("a change asked for an agent with no incarnation still holds once a change ahead of it gives the agent one", async (t) => {
	const f = await fixture(t), third = "third";
	await f.setProfile(third, [], null); // As an engine before #1756 made it.
	assert.equal(agents[third]!.incarnation, undefined);
	const entered = latch(), release = latch();
	f.store.beforeWrite = async () => { entered.resolve(); await release.promise; };
	const first = f.request("set", A, a, third); // Mints its identity, giving it an incarnation, then holds.
	await entered.promise;
	const second = f.request("set", B, b, third), removal = f.request("remove", A, undefined, third); // Asked of it with none.
	try { await setImmediate(); } finally { f.store.beforeWrite = async () => {}; release.resolve(); }
	assert.deepEqual([await first, await second, await removal], ["{}", "{}", "{}"]);
	await f.refresh();
	const incarnation = agents[third]!.incarnation;
	assert.ok(uuid.test(incarnation!));
	assert.equal((await f.bindings())[third], incarnation);
	assert.deepEqual(agents[third]!.variables, [{ name: B, set: true }]);
	assert.deepEqual(f.items.get((await f.accountOf(third))!), { [B]: b });
	// Stamped, as a first preparation does, and changed again: the same agent all through.
	await f.prepare([B], third);
	assert.equal(await f.request("set", B, replacement, third), "{}");
	assert.equal((await f.prepare([B], third))?.get(B)?.value, replacement);
	await f.refresh();
	assert.equal(agents[third]!.incarnation, incarnation);
});

// #1756: a command is given the values of the agent its conversation runs as when it asks, and of no other. The other agent
// of the id is as alike the first as can be: its name, the very same time, the same names and marks; only its incarnation differs.
async function twin(f: Awaited<ReturnType<typeof fixture>>): Promise<string> {
	await f.setProfile(lead, undefined); // agents.delete's commit; its clean-up not yet run.
	const theirs = randomUUID();
	await f.setProfile(lead, structuredClone(profile), theirs, 1);
	return theirs;
}
/** Why the command was not run, which says nothing of any value, identity or incarnation. */
async function refusedFor(f: Awaited<ReturnType<typeof fixture>>, asked: Promise<Record<string, string>>, secrets: string[]): Promise<void> {
	const why = await asked.then((given) => assert.fail(`given ${Object.keys(given).join(", ")}`), (error: Error) => error.message);
	assert.match(why, /^lead changed or was replaced while the variables you gave it were read, so the command was not run/);
	const incarnations = Object.values(await f.bindings());
	for (const kept of [...secrets, leadIncarnation, ...incarnations, ...f.owned(), "variables/owner"]) {
		assert.ok(!why.includes(kept) && !JSON.stringify(f.logs).includes(kept), "nothing private said or logged");
	}
}

test("a command asked while this engine's profiles are behind what is stored is given nothing of another agent given the id, or of none", async (t) => {
	const f = await fixture(t), newer = "stand-in-newer-agent-secret";
	const behind = structuredClone(agents);
	await twin(f);
	await f.request("set", A, newer);
	await f.request("set", B, replacement);
	const theirs = (await f.accountOf(lead))!;
	assert.notEqual(theirs, account);
	setAgents(structuredClone(behind)); // The first agent's profile, as this engine still holds it.
	await refusedFor(f, agentVariables(1), [newer, replacement, a, b]);
	await f.refresh();
	assert.deepEqual(await agentVariables(1), { [A]: newer, [B]: replacement }, "the other's own, once its profile is the one held");
	// Gone, while this engine still holds its profile.
	const held = structuredClone(agents);
	await f.setProfile(lead, undefined);
	setAgents(held);
	await refusedFor(f, agentVariables(1), [newer, replacement]);
	await f.refresh();
	assert.deepEqual(await agentVariables(1), {});
	assert.deepEqual(f.items.get(theirs), { [A]: newer, [B]: replacement }, "nothing changed");
});

for (const kind of ["own item", "proven item named by the id"] as const) for (const change of ["another agent given the id", "the agent gone", "the conversation run as another agent"] as const) {
	test(`a command whose values are being read when ${change} is not run with them (${kind})`, async (t) => {
		const proven = stamped({ [A]: a, [B]: b }, { [A]: true, [B]: true, [U]: false });
		const f = kind === "own item" ? await fixture(t) : await fixture(t, profile, structuredClone(proven.item), { stamp: proven.stamp });
		const newer = "stand-in-newer-agent-secret", first = kind === "own item" ? account : legacy;
		if (kind === "own item") {
			// Started on a Keychain that answered nothing, so the item is read for the command, not taken from what is kept.
			f.store.beforeRead = async () => { throw new Error("stand-in read refused"); };
			try { await f.restart(); } finally { f.store.beforeRead = async () => {}; }
		}
		const before = structuredClone(f.items.get(first));
		const entered = latch(), release = latch();
		// Held once, as the item is read, after the agent and its records were read for it.
		f.store.beforeRead = async () => { f.store.beforeRead = async () => {}; entered.resolve(); await release.promise; };
		const asked = agentVariables(1);
		await entered.promise;
		try {
			if (change === "another agent given the id") { await twin(f); await f.request("set", A, newer); }
			else if (change === "the agent gone") await f.setProfile(lead, undefined);
			else f.store.meta = { agentId: copy };
		} finally { release.resolve(); }
		await refusedFor(f, asked, [a, b, newer]);
		assert.deepEqual(f.items.get(first), before, "the first agent's item as it was");
		await f.refresh();
		assert.deepEqual(await agentVariables(1), change === "another agent given the id" ? { [A]: newer } : {}, "a command asked now: what is the agent's it runs as now");
	});
}

test("a command whose values are read as they move to an item of the agent's own, its incarnation given meanwhile, is given them as they are", async (t) => {
	const proven = stamped({ [A]: a, [B]: b }, { [A]: true, [B]: true, [U]: false });
	const f = await fixture(t, profile, structuredClone(proven.item), { stamp: proven.stamp });
	assert.equal(agents[lead]!.incarnation, undefined, "as an engine before #1756 made it");
	const behind = structuredClone(agents);
	const entered = latch(), release = latch();
	f.store.beforeRead = async () => { f.store.beforeRead = async () => {}; entered.resolve(); await release.promise; };
	const asked = agentVariables(1);
	await entered.promise;
	try {
		// The move gives the profile an incarnation, an identity and a new stamp, and marks U set.
		assert.equal(await f.request("set", U, replacement), "{}");
		assert.ok(uuid.test(agents[lead]!.incarnation!) && (await f.accountOf(lead)) !== undefined);
		setAgents(structuredClone(behind)); // This engine's profiles behind it: no incarnation, U not set.
	} finally { release.resolve(); }
	assert.deepEqual(await asked, { [A]: a, [B]: b, [U]: replacement }, "as stored, not as the profile it asked with");
	await f.refresh();
	assert.deepEqual(await agentVariables(1), { [A]: a, [B]: b, [U]: replacement });
});

// #1756: a worktree's set-up command is taken from the conversation's agent before an await (worktrees.ts), and asks for the
// values of that agent alone. Each change below is made in that await, after the agent was taken and before the values are asked.
for (const change of ["another agent given the id", "the agent gone", "the conversation run as another agent"] as const) for (const kind of ["with values", "with none"] as const) {
	test(`a command taken from an agent before ${change} is given nothing of the agent it runs as now (${kind})`, async (t) => {
		const f = kind === "with values" ? await fixture(t) : await fixture(t, [], {});
		const newer = "stand-in-newer-agent-secret", taken = agents[lead]!;
		assert.deepEqual(await agentVariables(1, taken), kind === "with values" ? { [A]: a, [B]: b } : {}, "unchanged: its own");
		if (change === "another agent given the id") {
			await f.setProfile(lead, undefined);
			await f.setProfile(lead, kind === "with values" ? structuredClone(profile) : [], randomUUID(), 1);
			if (kind === "with values") await f.request("set", A, newer);
		} else if (change === "the agent gone") await f.setProfile(lead, undefined);
		else {
			await f.request("set", A, newer, copy);
			f.store.meta = { agentId: copy };
		}
		await refusedFor(f, agentVariables(1, taken), [a, b, newer]);
		const now = change === "the agent gone" ? {} : change === "another agent given the id" && kind === "with none" ? {} : { [A]: newer };
		assert.deepEqual(await agentVariables(1), now, "a command asked now, as before: the agent's it runs as now");
	});
}

test("a command taken from an agent is given its values once its own binding gives it an incarnation meanwhile, and its own changes", async (t) => {
	const proven = stamped({ [A]: a, [B]: b }, { [A]: true, [B]: true, [U]: false });
	const f = await fixture(t, profile, structuredClone(proven.item), { stamp: proven.stamp });
	const taken = agents[lead]!;
	assert.equal(taken.incarnation, undefined, "as an engine before #1756 made it");
	assert.equal(await f.request("set", U, replacement), "{}"); // Moves its values to an item of its own, with an incarnation.
	assert.ok(uuid.test(agents[lead]!.incarnation!));
	assert.deepEqual(await agentVariables(1, taken), { [A]: a, [B]: b, [U]: replacement });
	const bound = agents[lead]!;
	assert.equal(await f.request("remove", B), "{}");
	assert.deepEqual(await agentVariables(1, bound), { [A]: a, [U]: replacement }, "as stored, not as the profile taken");
	assert.deepEqual(f.logs, []);
});
