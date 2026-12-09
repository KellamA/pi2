import assert from "node:assert/strict";
import test from "node:test";
import { bindCommand, commandForDevice, parseCommandSpec, type CommandIdentity } from "../src/checks.ts";

const catalogue = new Set(["ALREADY_SET", "NOT_SET", "ALTERNATE"]);
const exact = { command: "  printf '%s\\n' \"$ALREADY_SET\"\n", when: "changed", variables: ["NOT_SET", "ALREADY_SET"] } as const;
const shapeError = "Use only the command, its wake condition and its selected variables.";
const commandError = "A check's command must be 1 to 20,000 characters.";
const textError = "A check's command must be valid text with no NUL characters.";
const modeError = "Choose whether the check wakes on nonempty or changed output.";
const selectionError = "Choose at most 32 distinct variable names from this lead.";
const changedError = "This check no longer fits its folder or variables: edit it, then allow it again.";

for (const [name, input, message] of [
	["null spec", null, shapeError],
	["non-object spec", undefined, shapeError],
	["array spec", [], shapeError],
	["inherited spec", Object.create({ command: exact.command, when: exact.when }), shapeError],
	["unexpected field", { ...exact, shouldNotEchoThisKey: "private fixture" }, shapeError],
	["unexpected symbol field", { ...exact, [Symbol()]: true }, shapeError],
	["no command", { when: "changed" }, commandError],
	["nontext command", { ...exact, command: 42 }, commandError],
	["empty command", { ...exact, command: "" }, commandError],
	["command over 20000", { ...exact, command: "x".repeat(20_001) }, commandError],
	["NUL in command", { ...exact, command: "private\0fixture" }, textError],
	["unpaired surrogate in command", { ...exact, command: "private\ud800fixture" }, textError],
	["no mode", { command: exact.command }, modeError],
	["unknown mode", { ...exact, when: "not a mode" }, modeError],
	["nonarray selection", { ...exact, variables: { 0: "ALREADY_SET", length: 1 } }, selectionError],
	["explicit undefined selection", { ...exact, variables: undefined }, selectionError],
	["nontext selection", { ...exact, variables: [42] }, selectionError],
	["sparse selection", { ...exact, variables: Array(1) }, selectionError],
	["duplicate selection", { ...exact, variables: ["NOT_SET", "NOT_SET"] }, selectionError],
	["foreign selection", { ...exact, variables: ["NAME_OF_VARIABLE_BELONGING_TO_TEAM_ABOVE"] }, selectionError],
] as const) test(`refuses ${name} without echoing input`, () => {
	assert.throws(() => parseCommandSpec(input, catalogue), { name: "Error", message });
});

test("refuses an accessor without reading it", () => {
	const doNotRead = () => { throw new Error("private fixture"); };
	assert.throws(() => parseCommandSpec({ ...exact, get command() { return doNotRead(); } }, catalogue), { message: commandError });
	assert.throws(() => parseCommandSpec({ ...exact, get when() { return doNotRead(); } }, catalogue), { message: modeError });
	assert.throws(() => parseCommandSpec({ ...exact, get variables() { return doNotRead(); } }, catalogue), { message: selectionError });
	const selection = ["ALREADY_SET"];
	Object.defineProperty(selection, "0", { get: doNotRead });
	assert.throws(() => parseCommandSpec({ ...exact, variables: selection }, catalogue), { message: selectionError });
});

test("preserves command text and selection order, including a name with no value", () => {
	assert.deepEqual(parseCommandSpec(exact, catalogue), exact);
});

test("omitted selection is empty and an empty replacement keeps nothing", () => {
	const { command, when } = exact;
	assert.deepEqual(parseCommandSpec({ command, when }, catalogue), { command, when, variables: [] });
	assert.deepEqual(parseCommandSpec({ ...exact, variables: [] }, catalogue), { command, when, variables: [] });
});

test("accepts both command bounds, both modes, and 32 names", () => {
	const variables = Array.from({ length: 32 }, (_, n) => `VAR_${n}`);
	for (const input of [{ command: "x", when: "nonempty", variables }, { command: "x".repeat(19_998) + "\u{1F50E}", when: "changed", variables }]) {
		assert.deepEqual(parseCommandSpec(input, new Set(variables)), input);
	}
});

test("refuses 33 distinct names even if all belong to the lead", () => {
	const variables = Array.from({ length: 33 }, (_, n) => `VAR_${n}`);
	assert.throws(() => parseCommandSpec({ ...exact, variables }, new Set(variables)), { message: selectionError });
});

function fixture() {
	const spec = parseCommandSpec(exact, catalogue);
	const directory = { realPath: "/stand-in/project", dev: 2n ** 54n, ino: 2n ** 55n };
	const variableRevisions = new Map([["ALREADY_SET", "r2"], ["NOT_SET", "r1"], ["ALTERNATE", "r1"]]);
	const identity = { lead: "a-lead", directory, variableRevisions };
	return { spec, directory, variableRevisions, identity };
}

test("same bound fields give the same digest, ignoring unselected revisions and map order", () => {
	const { spec, identity, directory } = fixture();
	const { digest } = bindCommand(spec, identity);
	assert.match(digest, /^[a-f0-9]{64}$/);
	const variableRevisions = new Map([["ALTERNATE", "r3"], ["NOT_SET", "r1"], ["ALREADY_SET", "r2"]]);
	assert.equal(bindCommand({ ...spec, variables: [...spec.variables] }, { ...identity, directory: { ...directory }, variableRevisions }).digest, digest);
});

{
	const { spec, directory, identity, variableRevisions } = fixture();
	const { digest } = bindCommand(spec, identity);
	for (const [name, nextSpec, nextIdentity] of [
		["exact command text", { ...spec, command: spec.command.trim() }, identity],
		["wake mode", { ...spec, when: "nonempty" }, identity],
		["lead", spec, { ...identity, lead: "other-lead" }],
		["real path", spec, { ...identity, directory: { ...directory, realPath: "/stand-in/other" } }],
		["directory device", spec, { ...identity, directory: { ...directory, dev: directory.dev + 1n } }],
		["directory inode", spec, { ...identity, directory: { ...directory, ino: directory.ino + 1n } }],
		["selected name", { ...spec, variables: ["ALTERNATE", "ALREADY_SET"] }, identity],
		["selected name order", { ...spec, variables: [...spec.variables].reverse() }, identity],
		["selected revision", spec, { ...identity, variableRevisions: new Map(variableRevisions).set("ALREADY_SET", "r3") }],
		["unset name's revision", spec, { ...identity, variableRevisions: new Map(variableRevisions).set("NOT_SET", "r3") }],
	] as const) test(`digest binds ${name}`, () => {
		assert.notEqual(bindCommand({ ...nextSpec, variables: [...nextSpec.variables] }, nextIdentity).digest, digest);
	});

	for (const [name, incomplete] of [
		["no effective folder", { ...identity, directory: null }],
		["no lead", { ...identity, lead: "" }],
		["nontext lead", { ...identity, lead: undefined }],
		["no path", { ...identity, directory: { ...directory, realPath: undefined } }],
		["relative path", { ...identity, directory: { ...directory, realPath: "private/folder" } }],
		["NUL in path", { ...identity, directory: { ...directory, realPath: "/private\0folder" } }],
		["no device identity", { ...identity, directory: { ...directory, dev: undefined } }],
		["negative device identity", { ...identity, directory: { ...directory, dev: -1n } }],
		["no inode identity", { ...identity, directory: { ...directory, ino: undefined } }],
		["zero inode identity", { ...identity, directory: { ...directory, ino: 0n } }],
		["missing selected revision", { ...identity, variableRevisions: new Map([["ALREADY_SET", "r2"]]) }],
		["empty selected revision", { ...identity, variableRevisions: new Map(variableRevisions).set("NOT_SET", "") }],
	] as const) test(`refuses binding with ${name} without echoing input`, () => {
		assert.throws(() => bindCommand(spec, incomplete as CommandIdentity), { name: "Error", message: changedError });
	});
}

test("handle is an immutable snapshot of only the bound fields", () => {
	const { spec, directory, identity, variableRevisions } = fixture();
	const binding = bindCommand(spec, identity);
	spec.command = "changed after binding";
	spec.variables.reverse();
	directory.realPath = "/stand-in/changed";
	variableRevisions.set("NOT_SET", "r3");
	const handle = binding.handle;
	assert.deepEqual(handle, {
		spec: exact, lead: "a-lead", directory: { realPath: "/stand-in/project", dev: 2n ** 54n, ino: 2n ** 55n },
		variableRevisions: [{ name: "NOT_SET", revision: "r1" }, { name: "ALREADY_SET", revision: "r2" }],
	});
	for (const part of [binding, handle, handle.spec, handle.spec.variables, handle.directory, handle.variableRevisions, ...handle.variableRevisions]) {
		assert.equal(Object.isFrozen(part), true);
	}
});

test("a check with no names binds without a variable catalogue", () => {
	const { spec, identity } = fixture();
	const binding = bindCommand({ ...spec, variables: [] }, { ...identity, variableRevisions: new Map() });
	assert.deepEqual(binding.handle.variableRevisions, []);
});

test("a device's whole row spec contains only the mode and count", () => {
	const { spec } = fixture();
	assert.deepEqual(commandForDevice(spec), { when: "changed", variableCount: 2 });
	assert.deepEqual(commandForDevice({ ...spec, when: "nonempty", variables: [] }), { when: "nonempty", variableCount: 0 });
});
