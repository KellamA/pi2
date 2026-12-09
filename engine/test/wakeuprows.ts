import assert from "node:assert/strict";
import { wakeUpRowFor } from "../src/wakeuprows.ts";
import { defineWakeKind, type WakeUp } from "../src/wakeups.ts";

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
