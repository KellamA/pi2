// Real document commits, stand-in Keychain. No engine process, socket, or platform credential store.
import assert from "node:assert/strict";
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
import type { Engine } from "../src/features.ts";
import { agents, setAgents } from "../src/indexes.ts";
import { Agents, type AgentVariable } from "../src/state.ts";
import { agentVariables, copyAgentValues, prepareVariableValues, refusal, VariableValues, type VariableObjects, variableRevisionsIn, variableRevisionsNow, variables, variablesAccount } from "../src/variables.ts";

const lead = "lead", copy = "copy", account = variablesAccount(lead);
const A = "FIRST", B = "SECOND", U = "UNSET";
const markerKey = "!pi2-variable-generation";
const a = "stand-in-first-secret", b = "stand-in-second-secret", replacement = "stand-in-replacement";
const profile = [{ name: A, set: true }, { name: B, set: true }, { name: U, set: false }];
// Read the real document in the fixture without exporting its private token from the engine.
const StampDoc = defineDoc<{ agents: Record<string, { generation: string | null; names: Record<string, { set: boolean; revision: string }> }> }>({
	kind: "pi2.variableRevisions", scope: "session", version: 1, initial: () => ({ agents: {} }), checkpointWhen: () => true,
});

function latch() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

async function fixture(t: TestContext, names: AgentVariable[] = profile, raw: Record<string, unknown> = { [A]: a, [B]: b }) {
	const home = mkdtempSync(join(process.env.PI2_SCRATCH ?? tmpdir(), "pi2-variable-revisions-"));
	let db: Harness, feature: ReturnType<typeof variables>;
	const items = new Map<string, Record<string, unknown>>();
	items.set(account, raw);
	const logs: unknown[][] = [], calls: string[] = [];
	const store = { beforeWrite: async () => {}, afterWrite: async () => {}, beforeRead: async () => {} };
	const objects: VariableObjects = {
		async read(key) { calls.push(`read ${key}`); await store.beforeRead(); return structuredClone(items.get(key)); },
		async write(key, value) { calls.push(`write ${key}`); await store.beforeWrite(); items.set(key, structuredClone(value) as Record<string, unknown>); await store.afterWrite(); },
		async delete(key) { calls.push(`delete ${key}`); items.delete(key); },
		exclusive: async (_key, change) => change(), // The feature's two-store gate, not this fixture, serializes agent writes.
	};
	const commit = <T>(fn: (tx: Tx) => Promise<T>) => db.commit(fn, context);
	const refresh = async () => setAgents((await db.snapshot(Agents, context))!.agents);
	const blank = (id: string, variables: AgentVariable[], createdAt: number) =>
		({ id, name: id, description: "", color: "blue" as const, model: null, thinkingLevel: null, instructions: "", access: "ask" as const, cwd: null, delegates: [], maxTurns: null, createdAt, variables });
	/** `between` runs while the database is closed, as a restore is made with no engine running. */
	async function restart(between?: () => unknown) {
		await db?.close(context);
		await between?.();
		db = await Harness.open(await openNodeSqliteStorage(join(home, "session.sqlite")), { registry: createRegistry(), models: createModels() }, context);
		await commit(async (tx) => {
			const { agents } = await tx.doc(Agents);
			for (const id of [lead, copy]) agents[id] ??= blank(id, id === lead ? structuredClone(names) : [], id === lead ? 1 : 2);
		});
		await refresh();
		feature = variables({ meta: () => ({ agentId: lead }) } as unknown as Host, { harness: () => db, context: () => context, agents: () => agents, log: (...parts: unknown[]) => { logs.push(parts); } } as unknown as Engine, new VariableValues(objects));
		await feature.start!();
		// Drain existing startup reconciliation's reads, without extra fixture timing or touching another account's store.
		for (const id of [lead, copy]) await prepareVariableValues(id, []);
		await refresh();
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
	return { home, restart, refresh, request, read, prepare, now, items, calls, objects, store, logs,
		/** As agents.delete's commit with `undefined`; else a new profile, as agents.save gives a new agent of that id. */
		setProfile: async (id: string, variables: AgentVariable[] | undefined) => {
			await commit(async (tx) => {
				const { agents } = await tx.doc(Agents);
				if (variables === undefined) delete agents[id];
				else agents[id] = blank(id, variables, 3);
			});
			await refresh();
		},
		dup: () => feature.agentDuplicated!(lead, copy), forget: (id: string) => feature.deletingAgent!(id), stamp: () => db.snapshot(StampDoc, context),
		profileBytes: async (id: string) => JSON.stringify((await db.snapshot(Agents, context))?.agents[id]),
		dropStamp: () => commit((tx) => tx.retireDoc(StampDoc)),
		legacyList: (change: (list: AgentVariable[]) => AgentVariable[]) => commit(async (tx) => {
			const agent = (await tx.doc(Agents)).agents[lead]!;
			agent.variables = change(agent.variables!);
		}),
	};
}

test("never-stamped set, remove and copy keep legacy stored bytes", async (t) => {
	const f = await fixture(t, [{ name: A, set: true }], { FIRST: a });
	const leadHead = '{"id":"lead","name":"lead","description":"","color":"blue","model":null,"thinkingLevel":null,"instructions":"","access":"ask","cwd":null,"delegates":[],"maxTurns":null,"createdAt":1,"variables":';
	const copyHead = '{"id":"copy","name":"copy","description":"","color":"blue","model":null,"thinkingLevel":null,"instructions":"","access":"ask","cwd":null,"delegates":[],"maxTurns":null,"createdAt":2,"variables":';
	const raw = (id: string) => JSON.stringify(f.items.get(variablesAccount(id)));
	assert.equal(await f.profileBytes(lead), leadHead + '[{"name":"FIRST","set":true}]}');
	assert.equal(raw(lead), '{"FIRST":"stand-in-first-secret"}');
	assert.equal(await f.request("set", B, b), "{}");
	assert.equal(await f.profileBytes(lead), leadHead + '[{"name":"FIRST","set":true},{"name":"SECOND","set":true}]}');
	assert.equal(raw(lead), '{"FIRST":"stand-in-first-secret","SECOND":"stand-in-second-secret"}');
	assert.equal(await f.request("remove", A), "{}");
	assert.equal(await f.profileBytes(lead), leadHead + '[{"name":"SECOND","set":true}]}');
	assert.equal(raw(lead), '{"SECOND":"stand-in-second-secret"}');
	assert.equal(await f.profileBytes(copy), copyHead + '[]}');
	await f.dup();
	assert.equal(await f.profileBytes(copy), copyHead + '[{"name":"SECOND","set":false}]}');
	assert.equal(raw(copy), undefined);
	await copyAgentValues(lead, copy, [B]);
	assert.equal(await f.profileBytes(copy), copyHead + '[{"name":"SECOND","set":true}]}');
	assert.equal(raw(copy), '{"SECOND":"stand-in-second-secret"}');
	assert.equal(await f.profileBytes(lead), leadHead + '[{"name":"SECOND","set":true}]}');
	assert.equal(raw(lead), '{"SECOND":"stand-in-second-secret"}');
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
	await copyAgentValues(lead, copy, [name]);
	assert.equal((await values().read(variablesAccount(copy)))[name], a);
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

test("legacy refuses; selected values and unset revisions; restart and read-only binding; unchanged wire bytes", async (t) => {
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
	await copyAgentValues(lead, copy, [markerKey]);
	assert.equal(f.items.has(variablesAccount(copy)), false);
	assert.match((await f.profileBytes(copy))!, /"variables":\[\{"name":"!pi2-variable-generation","set":false\}\]\}$/);
});

test("copy has its own marker, forget removes it, and MCP writes stay unchanged", async (t) => {
	const f = await fixture(t);
	await f.prepare([A]);
	await f.dup(); await f.refresh();
	assert.equal(await f.prepare([A], copy), undefined);
	const generation = (id: string) => (f.items.get(variablesAccount(id))?.[markerKey] as string[] | undefined)?.[0];
	assert.ok(generation(copy));
	assert.notEqual(generation(copy), generation(lead));
	assert.equal((await f.prepare([A], copy))?.get(A)?.value, undefined);
	await copyAgentValues(lead, copy, [A]); await f.refresh();
	assert.deepEqual(Object.keys(f.items.get(variablesAccount(copy))!), [A, markerKey]);
	assert.ok(generation(copy));
	assert.equal(generation(copy), (await f.stamp())?.agents[copy]?.generation);
	assert.notEqual(generation(copy), generation(lead));
	const copied = (await f.prepare([A], copy))?.get(A);
	assert.equal(copied?.value, a);
	assert.notEqual(copied?.revision, (await f.read([A]))?.get(A));
	await f.forget(copy);
	assert.equal(f.items.has(variablesAccount(copy)), false);
	assert.equal(await f.read([A], copy), undefined);
	const mcp = new VariableValues(f.objects);
	await mcp.set("mcp-variables/server", A, a);
	assert.deepEqual(f.items.get("mcp-variables/server"), { [A]: a });
});

// #1756: an agent of no project takes the id its name makes, so an agent made after one was deleted can be given its id,
// and with it its Keychain item. A database restored from before the deletion brings the older profile back, its names
// marked set, while the item holds the newer agent's values. Commands, a check's launch and a copy must not be given
// them, and the newer agent's value must stay kept.
for (const variant of ["never stamped", "stamped", "deletion clean-up failed"] as const) {
	test(`a restored older profile does not take the values of a newer agent given its id (${variant})`, async (t) => {
		const f = await fixture(t), newer = "stand-in-newer-agent-secret";
		if (variant === "stamped") { await f.prepare([A]); assert.ok(await f.prepare([A])); }
		const folder = join(f.home, "backups");
		mkdirSync(folder);
		const backup = await createBackup(f.home, folder);
		await f.setProfile(lead, undefined);
		if (variant === "deletion clean-up failed") {
			const remove = f.objects.delete;
			f.objects.delete = async () => { throw new Error("stand-in removal refused"); };
			try { await assert.rejects(f.forget(lead), /could not be removed/); } finally { f.objects.delete = remove; }
		} else await f.forget(lead);
		await f.setProfile(lead, []);
		await f.request("set", A, newer);
		await f.restart(() => restoreBackup(f.home, backup));
		assert.deepEqual(agents[lead]?.variables?.map(({ name }) => name), [A, B, U], "the older profile is back");
		const commands = (await agentVariables(1))[A];
		await f.prepare([A]); // A first preparation may repair; the second is what a check launches with.
		const launch = (await f.prepare([A]))?.get(A)?.value;
		await f.dup(); await f.refresh();
		await copyAgentValues(lead, copy, [A]);
		const copied = f.items.get(variablesAccount(copy))?.[A];
		const kept = [...f.items.values()].some((item) => item[A] === newer);
		assert.deepEqual({ commands: commands === newer, launch: launch === newer, copied: copied === newer, kept },
			{ commands: false, launch: false, copied: false, kept: true });
	});
}

const owners = (f: Awaited<ReturnType<typeof fixture>>) => [...f.items.keys()].filter((key) => key.startsWith("variables/owner/"));

test("an agent given a retired id keeps an item of its own; what a failed clean-up left is never read, copied or changed", async (t) => {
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
	assert.equal(JSON.stringify(f.items.get(account)), left, "the item the id names is untouched");
	assert.deepEqual(f.calls.filter((call) => call.endsWith(` ${account}`)), [], "and never read");
});

test("an identity whose agent was deleted without its clean-up is retired at startup, and never given to the next agent of the id", async (t) => {
	const f = await fixture(t), third = "third", value = "stand-in-third-secret";
	await f.forget(third); // Its id retired once, so that its next agent keeps its values under an identity.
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
