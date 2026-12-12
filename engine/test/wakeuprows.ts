import assert from "node:assert/strict";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Teams, wireWakeupTeam } from "../src/teams.ts";
import { wakePlacementsIn, wakeUpRowFor, wakeViewsIn, wokenThisHour, type WakeUpRow } from "../src/wakeuprows.ts";
import { defineWakeKind, Wakeups, type WakeUp } from "../src/wakeups.ts";
import { WAKE_ENTRY, Wakes } from "../src/wakes.ts";
import { projectId, projectIn, scope, teamIn, withWakeStore } from "./wakefixtures.ts";

const mac = { kind: "mac", authenticated: true } as const;
const device = { kind: "device", seesList: (list: string) => list === "own:visible" } as const;
const secret = ["argument-value", "/private/work/folder", "https://example.test/endpoint", "printf private-command", "stored-binding", "approval-digest", "pending-body"];
const [arg, path, endpoint, command, binding, digest, pending] = secret;
const registration = { isCheck: true, carriesOutsideText: true, check: async () => {}, binding: async () => ({ digest: "test", handle: null }), run: async () => ({ found: [] }) };
function wake(kind: string, spec: WakeUp["spec"]): WakeUp {
	return { id: "u1", projectId: "project", team: "team", title: "Check", words: "Look again", kind, spec, every: 5, tell: "fired", on: true,
		allowed: { at: 1, need: "old-card", revision: 3, shown: digest!, binding: binding! }, asking: null, lastBinding: binding!,
		generation: 7, revision: 3, offBecause: `It failed three times in a row: ${endpoint}`, nextRunAt: 5,
		lastRun: { at: 4, outcome: "failed", why: `${command} at ${path}` }, failures: 3, found: [2, 3], pending: [{ at: 3, text: pending! }],
		createdAt: 1, updatedAt: 4, createdBy: { kind: "person" } };
}

const commandWake = wake("command", { command: command!, variables: ["SELECTED"], when: "changed", path: path! });
const toolWake = wake("tool", { serverId: "internal-id", tool: "Lookup", arguments: { secret: arg }, wakeForExisting: true, endpoint: endpoint! });
const workWake = wake("work", { list: "own:visible", events: ["itemOpened", "labelAdded"] });
const unknown = wake("test-later", { path: path! });
assert.deepEqual(wakeUpRowFor(commandWake, mac, 0)?.spec, { command, variables: ["SELECTED"], when: "changed" });
assert.ok(!Object.hasOwn(wakeUpRowFor(commandWake, { ...mac, authenticated: false }, 0)!, "spec"));
assert.deepEqual(wakeUpRowFor(toolWake, mac, 0)?.spec, { serverId: "internal-id", tool: "Lookup", argumentCount: 1, wakeForExisting: true });
assert.equal(wakeUpRowFor(toolWake, { ...mac, authenticated: false }, 0)?.spec, undefined, "the common wire has no tool selector fields");
assert.deepEqual(wakeUpRowFor(workWake, mac, 0)?.spec, workWake.spec);
assert.ok(!Object.hasOwn(wakeUpRowFor(commandWake, device, 0)!, "spec"), "no projection yet: don't send the spec at all");

defineWakeKind("command", { ...registration, forDevice: (spec) => ({ when: spec.when, variableCount: 1, command, path }) });
let toolProjection: (() => unknown) | undefined;
let eventProjection: unknown;
defineWakeKind("tool", { ...registration, forDevice: (spec) => toolProjection ? toolProjection() : ({ server: "Configured name", tool: spec.tool, wakeForExisting: true,
	argumentCount: 1, endpoint, arguments: { arg }, serverId: "internal-id" }) });
defineWakeKind("work", { ...registration, forDevice: (spec) => ({ list: spec.projectedList ?? spec.list, events: eventProjection ?? spec.events, path }) });
defineWakeKind("test-later", { ...registration, forDevice: () => ({ list: "own:visible", events: [], path }) });
const commandRow = wakeUpRowFor(commandWake, device, 3)!;
assert.deepEqual(commandRow, {
	id: "u1", projectId: "project", team: "team", title: "Check", words: "Look again", kind: "command", every: 5, tell: "fired", on: true,
	revision: 3, asking: null, nextRunAt: 5, failures: 3, found: [2, 3], createdAt: 1, updatedAt: 4, createdBy: { kind: "person" },
	allowed: true, pending: 1, wokenThisHour: 3, lastRun: { at: 4, outcome: "failed", why: "The command failed." },
	offBecause: "It failed three times in a row.", spec: { when: "changed", variableCount: 1 },
});
const toolRow = wakeUpRowFor({ ...toolWake, allowed: null, offBecause: path }, device, 0)!;
assert.equal(toolRow.allowed, false);
assert.equal(toolRow.offBecause, "Allow this wake-up again.");
assert.equal(toolRow.lastRun?.why, "The tool call failed.");
assert.deepEqual(toolRow.spec, { server: "Configured name", tool: "Lookup", argumentCount: 1, wakeForExisting: true });
const workRow = wakeUpRowFor({ ...workWake, offBecause: undefined }, device, 0)!;
assert.deepEqual(workRow.spec, workWake.spec);
assert.equal(workRow.lastRun?.why, "It failed.");
assert.ok(!Object.hasOwn(workRow, "offBecause"));
assert.equal(wakeUpRowFor({ ...workWake, spec: { ...workWake.spec, list: "own:hidden" } }, device, 0), undefined);
assert.ok(!Object.hasOwn(wakeUpRowFor({ ...workWake, spec: { ...workWake.spec, projectedList: "own:hidden" } }, device, 0)!, "spec"));
assert.ok(!Object.hasOwn(wakeUpRowFor({ ...commandWake, spec: { ...commandWake.spec, when: { command } } }, device, 0)!, "spec"));
const unknownRow = wakeUpRowFor(unknown, device, 0)!;
assert.ok(!Object.hasOwn(unknownRow, "spec"));
assert.equal(unknownRow.lastRun?.why, "It failed.");
const serialized = JSON.stringify([commandRow, toolRow, workRow, unknownRow]);
for (const fragment of [...secret, "SELECTED", "internal-id", "old-card", '"generation"', '"lastBinding"', '"arguments"']) assert.ok(!serialized.includes(fragment!), fragment);
assert.equal(wakeUpRowFor(commandWake, mac, 3)?.lastRun?.why, commandWake.lastRun?.why);
assert.ok(!Object.hasOwn(wakeUpRowFor(commandWake, mac, 3)!, "lastBinding"));
const plainTool = { server: "Configured name", tool: "Lookup", wakeForExisting: true, argumentCount: 1 };
const serializedTool = () => JSON.parse(JSON.stringify(wakeUpRowFor(toolWake, device, 0)));
toolProjection = () => Object.assign(Object.create({ server: plainTool.server }), { tool: "Lookup", wakeForExisting: true, argumentCount: 1 });
assert.ok(!Object.hasOwn(serializedTool(), "spec"), "inherited fields do not make a spec");
let got = 0;
toolProjection = () => ({ ...plainTool, get server() { got++; throw new Error("not data"); } });
assert.ok(!Object.hasOwn(serializedTool(), "spec"));
assert.equal(got, 0, "a throwing accessor is rejected without calling it");
toolProjection = () => ({ ...plainTool, get argumentCount() { return ++got === 1 ? 1 : path; } });
assert.ok(!Object.hasOwn(serializedTool(), "spec"), "even an accessor that first looks valid is rejected");
assert.equal(got, 0);
const unusual = ["itemOpened", "labelAdded"];
Object.defineProperty(unusual, Symbol.iterator, { value: function* () { got++; yield path; } });
eventProjection = unusual;
const serializedWork = () => JSON.parse(JSON.stringify(wakeUpRowFor(workWake, device, 0)));
assert.deepEqual(serializedWork().spec, { list: "own:visible", events: ["itemOpened", "labelAdded"] });
assert.equal(got, 0, "only checked array indices are written; the iterator never runs");
const tooMany = ["itemOpened", "pullOpened", "labelAdded", "itemOpened"];
Object.defineProperty(tooMany, 0, { get() { got++; return "itemOpened"; } });
eventProjection = tooMany;
assert.ok(!Object.hasOwn(serializedWork(), "spec"));
assert.equal(got, 0, "the work array length is bounded before its elements are inspected");
console.log("ok  wake-up rows pick only the connection's fields and replace device diagnostics");

await withWakeStore(async ({ commit, preview }) => {
	const ids = await commit(projectIn);
	await preview();
	await commit((tx) => teamIn(tx, ids));
	const now = new Date(2026, 11, 8, 12).getTime();
	wireWakeupTeam(async (id, tx) => tx === undefined ? undefined : (await tx.doc(Wakeups)).items[id]?.team);
	await commit(async (tx) => {
		(await tx.doc(Wakes)).woken[ids.current] = [now - 100];
		(await tx.doc(Wakeups)).items.u1 = { ...commandWake, ...scope };
		(await tx.doc(Wakeups)).items.u2 = { ...commandWake, ...scope, id: "u2" };
	});
	const placed = (findDelivery: boolean) => commit((tx) => tx.appendEntry(ids.current as unknown as ConversationId, {
		kind: WAKE_ENTRY, data: { ...(findDelivery ? { findDelivery } : { automatic: true }), items: [{ kind: "wakeup", ref: "u1" }] },
		model: [{ role: "user", content: [{ type: "text", text: "fixture" }], timestamp: now - 100 }],
	}));
	await placed(false); await placed(true); await placed(true); // Notice, automatic find delivery, ordinary leftovers.
	const placements = (await commit((tx) => wakePlacementsIn(tx, ids.current, now)))!;
	assert.deepEqual(placements, [{ at: now - 100, automatic: true, wakeups: ["u1"] }]);
	assert.equal(wokenThisHour("u1", placements, now), 1);
	const seen: [number, number | undefined][] = [];
	const views = () => commit((tx) => wakeViewsIn(tx, now, true, async (got, id, at) => {
		assert.equal(got, tx);
		seen.push([id, at]);
		return id === ids.current ? [{ at: now - 100, automatic: true, wakeups: ["u1", "u2"] }] : [];
	}));
	const before = (await views())!;
	assert.deepEqual(seen, [[ids.root, now], [ids.current, now]], "one scan at one clock for counts, two rows and expiry");
	assert.deepEqual(before.deviceCounts?.[ids.current], { thisHour: 1, today: 1 });
	assert.equal(before.next, now - 100 + 3_600_000);
	const rows = (event: typeof before.device) => event.projects[projectId]?.wakeups as WakeUpRow[] | undefined;
	assert.deepEqual(rows(before.device)?.map((r) => r.wokenThisHour), [1, 1]);
	assert.deepEqual(rows(before.device)?.[0]?.spec, { when: "changed", variableCount: 1 });
	assert.equal(rows(before.socket)?.[0]?.spec, undefined);
	assert.ok(before.mac);
	assert.deepEqual(rows(before.mac)?.[0]?.spec, { command, variables: ["SELECTED"], when: "changed" });
	assert.equal(rows(before.mac)?.[0]?.lastRun?.why, commandWake.lastRun?.why);
	assert.equal(rows(before.mac)?.[0]?.offBecause, commandWake.offBecause);
	for (const view of [before.socket, before.device]) {
		assert.equal(rows(view)?.[0]?.lastRun?.why, "The command failed.");
		assert.equal(rows(view)?.[0]?.offBecause, "It failed three times in a row.");
		assert.ok(!JSON.stringify(rows(view)).includes(command!), "raw command diagnostics are for the authenticated Mac only");
	}
	await commit(async (tx) => { (await tx.doc(Teams)).projects[projectId]!.teams[scope.team]!.madeBy = { kind: "unknown" } as never; });
	const after = (await views())!;
	assert.deepEqual(after.wakes.leadCounts?.[ids.current], { thisHour: 1, today: 1 }, "still counts on the Mac");
	assert.deepEqual(after.device.projects[projectId]?.teams, [], "the team dropped by the device projection");
	assert.deepEqual(after.deviceCounts, { [ids.root]: { thisHour: 0, today: 0 } }, "no count key for the dropped row, even if its id resolves");
	assert.equal(rows(after.device), undefined, "no wake-up of a dropped row either");
	assert.deepEqual(Object.keys(after.deviceLeads), [String(ids.root)], "send-time authorization starts only with projected leads");
	console.log("ok  rows, counts, visibility and expiry share one committed read");
});
