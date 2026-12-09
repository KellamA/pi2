// Real document commits, stand-in Keychain. No engine process, socket, or platform credential store.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineDoc, Harness, type Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { agentsEvent } from "../src/appevents.ts";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { agents, setAgents } from "../src/indexes.ts";
import { Agents, type AgentVariable } from "../src/state.ts";
import { agentVariables, copyAgentValues, prepareVariableValues, refusal, VariableValues, type VariableObjects, variableRevisionsIn, variableRevisionsNow, variables, variablesAccount } from "../src/variables.ts";

const lead = "lead", copy = "copy", account = variablesAccount(lead);
const A = "FIRST", B = "SECOND", U = "UNSET";
const a = "stand-in-first-secret", b = "stand-in-second-secret", replacement = "stand-in-replacement";
const profile = [{ name: A, set: true }, { name: B, set: true }, { name: U, set: false }];
// Read the real document in the fixture without exporting its private token from the engine.
const StampDoc = defineDoc<{ agents: Record<string, { generation: string | null }> }>({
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
	async function restart() {
		await db?.close(context);
		db = await Harness.open(await openNodeSqliteStorage(join(home, "session.sqlite")), { registry: createRegistry(), models: createModels() }, context);
		await commit(async (tx) => {
			const { agents } = await tx.doc(Agents);
			for (const id of [lead, copy]) agents[id] ??= { id, name: id, description: "", color: "blue", model: null, thinkingLevel: null, instructions: "", access: "ask", cwd: null, delegates: [], maxTurns: null, createdAt: id === lead ? 1 : 2, variables: id === lead ? structuredClone(names) : [] };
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
	return { restart, refresh, request, read, prepare, now, items, calls, objects, store, logs,
		dup: () => feature.agentDuplicated!(lead, copy), forget: (id: string) => feature.deletingAgent!(id), stamp: () => db.snapshot(StampDoc, context),
		legacyList: (change: (list: AgentVariable[]) => AgentVariable[]) => commit(async (tx) => {
			const agent = (await tx.doc(Agents)).agents[lead]!;
			agent.variables = change(agent.variables!);
		}),
	};
}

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
	assert.doesNotMatch(JSON.stringify(await f.stamp()), /stand-in-.*secret/);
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
	f.store.beforeRead = async () => { throw new Error("unavailable"); };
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

test("copy has its own marker, forget removes it, and MCP writes stay unchanged", async (t) => {
	const f = await fixture(t);
	await f.prepare([A]);
	await f.dup(); await f.refresh();
	assert.equal(await f.prepare([A], copy), undefined);
	const marker = (id: string) => Object.values(f.items.get(variablesAccount(id))!).find(Array.isArray);
	assert.ok(marker(copy));
	assert.notDeepEqual(marker(copy), marker(lead));
	assert.equal((await f.prepare([A], copy))?.get(A)?.value, undefined);
	await copyAgentValues(lead, copy, [A]); await f.refresh();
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
