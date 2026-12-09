import assert from "node:assert/strict";
import { test } from "node:test";
import { type WatcherFacts, watcherReasons, watcherToolNames } from "../src/watchers.ts";

const wakeReason = "A wake-up gives this lead text from outside the project.";
const serverReason = "A tool server can give this lead text from outside the project.";
const historyReason = "This conversation has already received text from outside the project.";
const lead: WatcherFacts = { teamsOn: true, wakeups: [], mcpServers: [], currentConversation: 42 };
const outsideWake = { on: true, tell: "found", carriesOutsideText: true } as const;

function reasons(facts: Partial<WatcherFacts>) {
	return watcherReasons({ ...lead, ...facts });
}

test("teams off suppresses all current watcher reasons, not just source reasons", () => {
	assert.deepEqual(reasons({ teamsOn: false, wakeups: [outsideWake], mcpServers: ["external"], outsideTextIn: [42] }), []);
});

test("an enabled find-carrying wake is enough even before it has run", () => {
	assert.deepEqual(reasons({ wakeups: [outsideWake] }), [wakeReason]);
});

for (const [reason, wakeup] of [
	["off", { ...outsideWake, on: false }],
	["only says it fired", { ...outsideWake, tell: "fired" }],
	["a registered kind with no outside text (work)", { ...outsideWake, carriesOutsideText: false }],
	["an unregistered kind", { on: true, tell: "found" }],
] satisfies [string, WatcherFacts["wakeups"][number]][]) {
	test(`a wake-up that is ${reason} is not a source`, () => {
		assert.deepEqual(reasons({ wakeups: [wakeup] }), []);
	});
}

test("each configured MCP server needs its own committed declaration, even before tools are listed", () => {
	assert.deepEqual(reasons({ mcpServers: ["declared", "external"], ownData: { declared: 0 } }), [serverReason]);
	assert.deepEqual(reasons({ mcpServers: ["declared"], ownData: { declared: 0 } }), []);
});

test("an inherited ownData entry is not a declaration", () => {
	assert.deepEqual(reasons({ mcpServers: ["constructor"], ownData: {} }), [serverReason]);
});

test("only a mark on the current conversation makes it a watcher after its sources are gone", () => {
	const outsideTextIn = [42, 17];
	assert.deepEqual(reasons({ outsideTextIn }), [historyReason]);
	assert.deepEqual(reasons({ outsideTextIn, currentConversation: 43 }), [], "Start fresh leaves the old marks behind");
	assert.deepEqual(reasons({ outsideTextIn, currentConversation: 17 }), [historyReason], "the mark need not be first");
});

test("a lead without a current conversation has no mark, even with a damaged null entry", () => {
	const damaged = [null] as unknown as readonly number[];
	assert.deepEqual(reasons({ outsideTextIn: damaged, currentConversation: null }), []);
});

test("reasons are fixed and bounded, even with multiple sources carrying untrusted words", () => {
	const wake = { ...outsideWake, title: "untrusted title", found: ["untrusted find"] };
	const facts = { wakeups: [wake, wake], mcpServers: ["untrusted server name", "untrusted server URL"], outsideTextIn: [42], name: "untrusted lead name" };
	assert.deepEqual(reasons(facts), [wakeReason, serverReason, historyReason]);
});

const watcherBuiltins = ["work", "propose", "team", "needs_you"];
const mcpName = "mcp__mail__read";
const otherServer = "mcp__other__read";
const writable = "mcp__mail__write";
const unknown = "mcp__mail__unknown_hint";
const retired = "mcp__mail__retired";
const notAllowed = "mcp__mail__not_allowed";

function kept(names: readonly string[], allowed: readonly string[], tools: Parameters<typeof watcherToolNames>[2]) {
	return [...watcherToolNames(names, new Set(allowed), tools)];
}

test("the only builtins kept are work, propose, team and needs_you", () => {
	const otherTools = [
		"bash", "read", "write", "edit", "find_files", "list_files", "search_files", "read_reference",
		"codemode", "computer", "browser", "web_fetch", "web_search", "remember", "forget", "schedule_task",
		"update_plan", "delegate", "sub_chats", "project_agents", "project_rules", "project_settings", "reports", "ask_user",
	];
	assert.deepEqual(kept([...otherTools, ...watcherBuiltins], [], []), watcherBuiltins);
});

test("only resolved names are kept; neither a builtin nor a catalogue entry is added", () => {
	assert.deepEqual(kept(["work"], [mcpName], [{ name: mcpName, readOnly: true }]), ["work"]);
});

test("MCP needs the exact allowed name in the live catalogue of the lead's servers and a true read-only mark", () => {
	const names = [otherServer, writable, unknown, retired, notAllowed, mcpName];
	const allowed = [otherServer, writable, unknown, retired, mcpName];
	const tools = [{ name: writable, readOnly: false }, { name: unknown }, { name: notAllowed, readOnly: true }, { name: mcpName, readOnly: true }];
	assert.deepEqual(kept(names, allowed, tools), [mcpName]);
});

test("a non-MCP name cannot be authorized by the MCP allow-list", () => {
	assert.deepEqual(kept(["bash"], ["bash"], [{ name: "bash", readOnly: true }]), []);
});

test("only the boolean true, not a truthy read-only mark, is authoritative", () => {
	const notBoolean = "true" as unknown as boolean;
	assert.deepEqual(kept([mcpName], [mcpName], [{ name: mcpName, readOnly: notBoolean }]), []);
});

test("losing approval or the read-only mark removes a previously allowed tool on the next check", () => {
	const selection = new Set([mcpName]);
	const tool = { name: mcpName, readOnly: true };
	const check = () => watcherToolNames([mcpName], selection, [tool]).has(mcpName);
	assert.equal(check(), true);
	selection.delete(mcpName);
	assert.equal(check(), false);
	selection.add(mcpName);
	tool.readOnly = false;
	assert.equal(check(), false);
});
