import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { HookApi, ToolExecutionApi, ToolHookCall, ToolHooks, Tx } from "@earendil-works/pi-durable";
import { McpClient } from "@earendil-works/pi-mcp";
import { type Host, pi2Extension } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { McpServers } from "../src/mcp.ts";
import { type Project, Projects } from "../src/projects.ts";
import { type AgentProfile, Agents, Library } from "../src/state.ts";
import { checkTeamCallerIn } from "../src/teamtool.ts";
import { checkTeamWorkIn } from "../src/teamworkpolicy.ts";
import { isWatcher, putMember, putTeam, type Team, teams, Teams, type TeamsDoc, TEAM_SWITCHES, topRefusalIn, wireRetainedLookOver } from "../src/teams.ts";
import { defineWakeKind, type WakeUp, Wakeups } from "../src/wakeups.ts";
import { markOutsideText, sourceRefusal, type WatcherFacts, watcherReasons, watchers, watcherToolNames } from "../src/watchers.ts";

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

test("a source makes a lead without a current conversation a watcher", () => {
	assert.deepEqual(reasons({ currentConversation: null, wakeups: [outsideWake] }), [wakeReason]);
	assert.deepEqual(reasons({ currentConversation: null, mcpServers: ["external"] }), [serverReason]);
});

test("a similar prefix and another server's live same short name are not the selected name", () => {
	const prefix = `${mcpName}_more`;
	assert.deepEqual(kept([prefix, otherServer, mcpName], [mcpName], [{ name: prefix, readOnly: true }, { name: otherServer, readOnly: true }]), []);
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

const WEB = "t-10000000-0000-0000-0000-000000000001";
const CHILD = "t-10000000-0000-0000-0000-000000000002";
const PROJECT = "shop";
const PREVIEW_OFF = "Teams are off. Turn on the teams preview to write to this conversation.";
const CHECK_FAILED = "pi² could not check this conversation's watcher tools.";
const FORK = "This conversation holds text from outside the project, so it cannot be forked: a fork would read it with tools.";
const WORK = "A watcher only lists and shows its lead's work: propose an item with propose.";
const REPORT = "A watcher only reports, to the person: use team with report.";
const TREE = "Web is a watcher: it can have no agents or leads under it.";
const SOURCE = "This brings in outside text, which would make Web a watcher, with no shell and no workers. Make a watcher of its own instead.";
const denied = `${mcpName} is not one of the read-only tools the person allowed Web.`;
const context = BACKGROUND_CONTEXT;
const teamSwitches = Object.fromEntries(TEAM_SWITCHES.map((name) => [name, true])) as Team["withoutAsking"];
const row = (id = WEB, fields: Partial<Team> = {}): Team => ({
	id, projectId: PROJECT, lead: id === WEB ? "web" : "child", above: PROJECT, conversation: id === WEB ? 42 : 44, earlier: id === WEB ? [41] : [],
	list: "own", withoutAsking: teamSwitches, createdAt: 1, updatedAt: 1, madeBy: { kind: "person" }, ...fields,
});
const profile = (id: string, name: string, source: string[] = []) => ({ id, name, mcpServers: source, projectId: PROJECT, access: "ask" }) as AgentProfile;
const project = { id: PROJECT, name: "Shop", orchestratorId: "top", conversation: 10, earlier: [9], repository: null, folder: null, settings: { withoutAsking: teamSwitches } } as unknown as Project;
const teamsDoc = (): TeamsDoc => ({ preview: { on: true, at: 1 }, projects: { [PROJECT]: {
	teams: { [WEB]: row(), [CHILD]: row(CHILD) }, members: { web: WEB, child: CHILD }, news: {}, conversationTeams: { 40: WEB, 41: WEB, 42: WEB },
} } });
const otherTools = [
	"bash", "read", "write", "edit", "find_files", "list_files", "search_files", "read_reference", "write_document", "present", "look", "make_picture",
	"codemode", "computer", "browser", "web_fetch", "web_search", "remember", "forget", "schedule_task", "schedule", "update_plan", "delegate",
	"sub_chats", "project_agents", "project_rules", "project_settings", "project_read", "reports", "ask_user", "mcp__unlisted__read",
];
const workDenied = ["file", "note", "take", "release", "wait", "block", "resume", "finish", "pull_request", "update_pull_request", "review", "assign", "close", "reopen", "edit", "classify", "merge", "send_back"];
const teamDenied = ["list", "message", "ask", "cancel", "answer", "propose"];

// A fixture of the owning seams, not a boot of the engine. A competing commit replaces the read point and the original
// edit is retried against the whole new draft; a refusal must discard *every* write made by that edit.
function fixture() {
	let docs: Map<unknown, any>;
	let revision = 0;
	const observers: { advance(publication: unknown): void }[] = [];
	const flags = { badRead: false, approvals: 0, beforePublish: undefined as (() => Promise<unknown>) | undefined };
	const reset = (source = ["mail"]) => {
		docs = new Map<unknown, any>([
			[Teams, teamsDoc()], [Agents, { agents: { top: profile("top", "Orchestrator"), web: profile("web", "Web", source), child: profile("child", "Child"), copy: profile("copy", "Copy"), member: profile("member", "Member") } }],
			[Projects, { projects: { [PROJECT]: structuredClone(project) } }], [Wakeups, { items: {}, next: 1 }],
			[Library, { conversations: Object.fromEntries([[9, "top"], [10, "top"], [40, "web"], [41, "web"], [42, "web"], [44, "child"]].map(([id, agent]) => [id, { projectId: PROJECT, projectAgentId: agent, access: "ask" }])) }],
		]);
		revision++;
		flags.approvals = 0;
	};
	reset();
	const snapshot = async (token: unknown) => {
		if (flags.badRead && token === Teams) throw new Error("outside diagnostic must not be disclosed");
		return structuredClone(docs.get(token));
	};
	const commit = async <T,>(edit: (tx: Tx) => Promise<T>): Promise<T> => {
		for (;;) {
			const at = revision;
			const draft = new Map([...docs].map(([token, value]) => [token, structuredClone(value)]));
			const result = await edit({ doc: async (token: unknown) => { assert.ok(draft.has(token)); return draft.get(token); } } as Tx);
			const beforePublish = flags.beforePublish;
			flags.beforePublish = undefined;
			await beforePublish?.();
			if (revision !== at) continue;
			const changes = [...draft].filter(([token, value]) => JSON.stringify(value) !== JSON.stringify(docs.get(token)))
				.map(([token]) => ({ type: "document", record: { kind: (token as { definition: { kind: string } }).definition.kind } }));
			docs = draft;
			if (changes.length > 0) revision++;
			for (const observer of observers) observer.advance({ changes });
			return result;
		}
	};
	return { reset, snapshot, commit, flags, observeCommits: (observer: typeof observers[number]) => observers.push(observer) };
}

async function editTeams(tx: Tx, edit: (doc: TeamsDoc, tree: TeamsDoc["projects"][string]) => void) {
	const doc = await tx.doc(Teams) as TeamsDoc;
	edit(doc, doc.projects[PROJECT]!);
}

async function saveServers(tx: Tx, agent: string, source: string[], check?: ReturnType<typeof watchers>["agentSavingIn"]) {
	const { agents } = await tx.doc(Agents);
	const before = structuredClone(agents[agent]!) as AgentProfile;
	const after = { ...before, mcpServers: source };
	agents[agent] = after;
	const block = await check?.(tx, before, after);
	if (block !== undefined) throw new Error(block);
}

const wake: Partial<WakeUp> = { on: true, tell: "found", kind: "test-outside", projectId: PROJECT, team: WEB };
async function saveWake(tx: Tx, fields: Partial<WakeUp> = {}, check = false) {
	(await tx.doc(Wakeups)).items.wake = { ...wake, ...fields } as WakeUp;
	const block = check ? await sourceRefusal(tx, WEB) : undefined;
	if (block !== undefined) throw new Error(block);
}

test("watcher feature installed only in the fixture", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "pi2-watcher-test-"));
	const store = fixture();
	const { commit, snapshot, flags, reset } = store;
	// No subprocess, HTTP connection, provider or credential store is called. The real MCP registration and reconnect
	// code receives a new client each time; the mocked call checks the committed mark first.
	let readOnly = true, calls = 0;
	const tool = (name: string, hint?: boolean) => ({ name, inputSchema: { type: "object" as const }, annotations: { readOnlyHint: hint } });
	t.mock.method(McpClient.prototype, "connect", async () => {});
	t.mock.method(McpClient.prototype, "close", async () => {});
	t.mock.method(McpClient.prototype, "listTools", async () => [tool("read", readOnly), tool("write", false), tool("unknown_hint"), tool("read_more", true)]);
	let beforeSource: () => Promise<void> = async () => {};
	t.mock.method(McpClient.prototype, "callTool", async () => {
		await beforeSource();
		calls++;
		return { content: [{ type: "text", text: "fixture MCP result" }] };
	});
	writeFileSync(join(home, "mcp.json"), JSON.stringify(["mail", "other"].map((id) => ({ id, name: id === "mail" ? "Mail" : "Other", transport: "stdio", command: "not-started", enabled: true }))));
	const servers = new McpServers(home, { list: async () => [] } as never);
	t.after(async () => { await servers.stop(); rmSync(home, { recursive: true }); });
	await servers.start();
	assert.equal(servers.list()[0]?.status, "connected");
	const engine = { harness: () => store, context: () => context, home, log: () => {}, broadcast: () => {} } as unknown as Engine;
	const host = {
		features: [], ready: Promise.resolve(), toolRefusal: () => undefined, meta: () => ({ access: "ask" }), agentOf: () => undefined,
		changesThings: (name: string) => servers.changesThings(name), inbox: { ask: async () => { flags.approvals++; return "allow"; } },
	} as unknown as Host;
	const teamFeature = teams(host, engine);
	const feature = watchers(host, engine);
	host.features.push(teamFeature, feature);
	await teamFeature.start!();
	await feature.start!();
	wireRetainedLookOver((id) => id === 90);
	defineWakeKind("test-outside", { carriesOutsideText: true } as Parameters<typeof defineWakeKind>[1]);
	defineWakeKind("test-work", { carriesOutsideText: false } as Parameters<typeof defineWakeKind>[1]);
	const ext = pi2Extension(host);
	let nextTask = 0;
	const invocation = (name: string, args: object = {}, id = 42, nested = false, read = snapshot) => {
		const taskId = String(++nextTask), callId = `call-${taskId}`;
		const api = { snapshot: read, commit, conversationId: id, taskId, callId, memo: async () => undefined } as unknown as HookApi & ToolExecutionApi;
		const call = { id: callId, name, arguments: args, ...(nested ? { parent: { taskId: "parent", callId: "script" } } : {}) } as ToolHookCall;
		const gates = ext.hooks!.map(({ handlers }) => handlers as Partial<ToolHooks>).filter((hook) => hook.beforeTool !== undefined);
		const check = (index: number) => gates[index]?.beforeTool?.(call, api, context);
		const before = async () => {
			for (let i = 0; i < gates.length; i++) {
				const verdict = await check(i);
				if (verdict?.block !== undefined) return verdict.block;
			}
			return undefined;
		};
		return { api, call, checkPolicy: () => check(1), checkApproval: () => check(2), before };
	};
	const keptByFeature = (id: number, names = [...watcherBuiltins, ...otherTools, mcpName], read = snapshot) => feature.narrowTools!(names, id, { snapshot: read } as never);
	const fork = (id: number) => commit((tx) => feature.forkRefusalIn!(tx, id));
	const watcherIn = (id = WEB) => commit((tx) => isWatcher(id, tx));
	const registration = () => servers.extension().tools!.find((one) => one.name === mcpName)!;
	const stage = (edit: Parameters<typeof editTeams>[1]) => commit((tx) => editTeams(tx, edit));
	const select = (...names: string[]) => stage((_, tree) => { tree.teams[WEB]!.watcherTools = names; });
	const mustRefuse = async (result: { before(): Promise<string | undefined> }, words: string) => assert.equal(await result.before(), words);

	await t.test("standing and the watcher row use configured sources, registered wake kinds, and current marks only", async () => {
		reset([]);
		assert.equal(await watcherIn(), false);
		await commit((tx) => saveWake(tx, { kind: "test-work" }));
		assert.equal(await watcherIn(), false);
		await commit((tx) => saveWake(tx));
		assert.equal(await watcherIn(), true);
		const listing = await teamFeature.handlers!["teams.list"]!({}, {} as never) as { projects: Record<string, { teams: { id: string; watcher: unknown }[] }> };
		assert.deepEqual(listing.projects[PROJECT]?.teams.find((team) => team.id === WEB)?.watcher, { why: [wakeReason] });
		await commit((tx) => saveWake(tx, { on: false }));
		await commit((tx) => saveServers(tx, "web", ["not-connected"]));
		assert.equal(await watcherIn(), true, "configured before a server lists tools");
		await stage((doc) => { doc.ownData = { "not-connected": 0 }; });
		assert.equal(await watcherIn(), false);
		assert.equal(await isWatcher(WEB), false, "non-transactional read sees the committed declaration too");
		assert.throws(() => watchers(host, engine), /wired already/);
	});

	await t.test("offering, normal calls, nested calls, stale calls and the three scoped actions", async () => {
		reset();
		await select(mcpName, writable, unknown, "mcp__mail__missing", otherServer);
		const names = [...otherTools, ...watcherBuiltins, mcpName, writable, unknown, retired, otherServer, "mcp__mail__read_more"];
		assert.deepEqual([...(await keptByFeature(42, names))!], [...watcherBuiltins, mcpName]);
		for (const name of otherTools) {
			const words = name.startsWith("mcp__") ? /not one of the read-only tools/ : /is not open to Web/;
			for (const nested of [false, true]) assert.match((await invocation(name, {}, 42, nested).before())!, words, name);
		}
		for (const name of [writable, unknown, retired, otherServer, "mcp__mail__read_more"]) assert.match((await invocation(name).before())!, /not one of the read-only tools/);
		for (const action of workDenied) await mustRefuse(invocation("work", { action }), WORK);
		for (const action of teamDenied) await mustRefuse(invocation("team", { action }), REPORT);
		for (const [name, actions] of [["work", ["list", "show"]], ["team", ["report"]], ["needs_you", ["ask", "withdraw", "list"]]] as const) {
			for (const action of actions) assert.equal(await invocation(name, { action }).before(), undefined);
		}
		assert.match((await invocation("needs_you", { action: "answer" }).before())!, /not open to Web/);
		assert.equal(await invocation("propose").before(), undefined, "the fence grants no registration");
		assert.equal(ext.tools?.some((one) => one.name === "propose"), false);
		const missing = invocation("bash");
		const result = await (feature.hooks![0]!.handlers as ToolHooks).afterTool(missing.call, { diagnostics: [{ code: "tool_unavailable", message: "missing", severity: "error" }] }, missing.api, context);
		assert.match(result!.diagnostics![0]!.message, /not open to Web/);
		assert.equal(flags.approvals, 0);
		assert.equal(calls, 0);
	});

	await t.test("offering and pre-approval retry once on any policy revision, and fail closed on a second drift", async () => {
		// Change a committed document just after it was captured. Background row refreshes use the ordinary reader.
		const during = (trigger: unknown, ...edits: (() => Promise<unknown>)[]) => async (token: unknown) => {
			const value = await snapshot(token);
			if (token === trigger) await edits.shift()?.();
			return value;
		};
		for (const [doc, addSource] of [
			[Teams, () => stage((value) => { delete value.ownData; })],
			[Agents, () => commit((tx) => saveServers(tx, "web", ["mail"]))],
			[Wakeups, () => commit((tx) => saveWake(tx))],
		] as const) {
			const ordinary = async () => {
				reset(doc === Teams ? ["mail"] : []);
				if (doc === Teams) await stage((value) => { value.ownData = { mail: 0 }; });
			};
			await ordinary();
			assert.deepEqual([...(await keptByFeature(42, undefined, during(doc, addSource)))!], watcherBuiltins);
			await ordinary();
			const verdict = await invocation("read", {}, 42, false, during(doc, addSource)).checkPolicy();
			assert.match(verdict?.block ?? "", /read is not open to Web/);
		}
		const add = () => commit((tx) => saveServers(tx, "web", ["mail"]));
		const remove = () => commit((tx) => saveServers(tx, "web", []));
		reset([]);
		assert.deepEqual([...(await keptByFeature(42, undefined, during(Agents, add, remove)))!], []);
		assert.deepEqual((await snapshot(Agents)).agents.web.mcpServers, [], "both sampled revisions changed, even though the original value returned");
		reset([]);
		await mustRefuse(invocation("read", {}, 42, false, during(Agents, add, remove)), CHECK_FAILED);
		assert.deepEqual((await snapshot(Agents)).agents.web.mcpServers, []);
		assert.equal(flags.approvals, 0);
	});

	await t.test("dispatchers refuse writes even if an alternate route bypasses the tool hook", async () => {
		reset();
		for (const action of teamDenied) await assert.rejects(commit((tx) => checkTeamCallerIn(tx, 42, action)), { message: REPORT });
		assert.equal((await commit((tx) => checkTeamCallerIn(tx, 42, "report"))).watcher, true);
		const actor = { kind: "agent", conversationId: 42, agentId: "web" } as const;
		for (const action of workDenied) await assert.rejects(commit((tx) => checkTeamWorkIn(tx, PROJECT, actor, action as Parameters<typeof checkTeamWorkIn>[3])), { message: WORK });
		const listing = await commit((tx) => checkTeamWorkIn(tx, PROJECT, actor, "list"));
		assert.equal(listing.target.list, `pi2:${PROJECT}`);
		await assert.rejects(commit((tx) => checkTeamWorkIn(tx, PROJECT, actor, "show", `pi2:${CHILD}`)));
		await assert.rejects(commit((tx) => checkTeamCallerIn(tx, 40, "report")), /current conversation/);
	});

	await t.test("MCP revocation in one turn, and a refusal creates neither an approval nor an invocation", async () => {
		reset();
		await select(mcpName);
		const allowed = invocation(mcpName);
		assert.ok((await keptByFeature(42))?.has(mcpName));
		assert.equal(await allowed.before(), undefined);
		const old = registration();
		await select();
		await mustRefuse(invocation(mcpName), denied);
		await assert.rejects(old.execute({}, allowed.api, context), { message: denied });
		assert.equal(flags.approvals, 0);
		assert.equal(calls, 0);
		assert.equal((await snapshot(Teams)).projects[PROJECT].teams[WEB].outsideTextIn, undefined);
	});

	await t.test("a reconnect never substitutes another registration or presents its approval", async () => {
		reset();
		await select(mcpName);
		const request = invocation(mcpName);
		assert.equal(await request.checkPolicy(), undefined);
		const old = registration();
		readOnly = false;
		await servers.reconnect("mail");
		assert.equal(servers.changesThings(mcpName), true);
		assert.equal(await request.checkApproval(), undefined);
		assert.equal(flags.approvals, 0);
		await assert.rejects(old.execute({}, request.api, context), { message: denied });
		await assert.rejects(registration().execute({}, request.api, context), { message: denied });
		assert.equal(calls, 0);
		readOnly = true;
		await servers.reconnect("mail");
		assert.equal((await request.checkPolicy())?.block, denied, "a second check does not rebind the call");
		const next = invocation(mcpName);
		assert.equal(await next.before(), undefined);
		const checked = registration();
		flags.beforePublish = () => servers.reconnect("mail");
		await assert.rejects(checked.execute({}, next.api, context), { message: denied });
		assert.equal(calls, 0, "even a reconnect after the final committed check never invokes the substitute");
	});

	await t.test("dispatch marks outside text before calling; own data and own conversation never get a lead's mark", async () => {
		reset();
		await select(mcpName, otherServer);
		await commit((tx) => saveServers(tx, "web", ["mail", "other"]));
		await stage((doc) => { doc.ownData = { other: 0 }; });
		const ownServer = invocation(otherServer);
		assert.equal(await ownServer.before(), undefined);
		await servers.extension().tools!.find((one) => one.name === otherServer)!.execute({}, ownServer.api, context);
		assert.equal((await snapshot(Teams)).projects[PROJECT].teams[WEB].outsideTextIn, undefined);
		const ownConversation = invocation(mcpName, {}, 40);
		assert.equal(await ownConversation.before(), undefined);
		await registration().execute({}, ownConversation.api, context);
		assert.equal((await snapshot(Teams)).projects[PROJECT].teams[WEB].outsideTextIn, undefined);
		beforeSource = async () => assert.deepEqual((await snapshot(Teams)).projects[PROJECT].teams[WEB].outsideTextIn, [42]);
		const current = invocation(mcpName);
		assert.equal(await current.before(), undefined);
		assert.equal((await snapshot(Teams)).projects[PROJECT].teams[WEB].outsideTextIn, undefined, "approval was not a source invocation");
		await registration().execute({}, current.api, context);
		beforeSource = async () => {};
		assert.equal(calls, 3);
	});

	await t.test("unbound MCP dispatch rechecks a current lead, even with no watcher reasons", async (dispatchTest) => {
		const ownData = async () => {
			reset();
			await stage((doc) => { doc.ownData = { mail: 0 }; });
			await select(mcpName);
			assert.equal(await watcherIn(), false);
			const request = invocation(mcpName);
			assert.equal(await request.before(), undefined);
			return request;
		};
		const clearDeclaration = () => stage((doc) => { delete doc.ownData; });
		const marks = async () => (await snapshot(Teams)).projects[PROJECT].teams[WEB].outsideTextIn;
		const transitions = [
			["standing gained by a newly external server", clearDeclaration, denied, undefined],
			["standing gained by a committed mark", () => commit((tx) => markOutsideText(tx, WEB, 42)), denied, [42]],
			["the lead's last source removed", async () => {
				await clearDeclaration();
				assert.equal(await watcherIn(), true);
				await commit((tx) => saveServers(tx, "web", []));
				assert.equal(await watcherIn(), false);
			}, denied, undefined],
			["preview switched off", () => stage((doc) => { doc.preview!.on = false; }), PREVIEW_OFF, undefined],
		] as const;
		for (const [reason, change, message, expected] of transitions) {
			await dispatchTest.test(reason, async () => {
				const request = await ownData();
				const resolved = registration(), called = calls;
				await change();
				await assert.rejects(resolved.execute({}, request.api, context), { message });
				assert.equal(calls, called, "no invocation and therefore no result, even to an unmarked lead");
				assert.deepEqual(await marks(), expected, "no outside mark is written for a denied call");
				assert.equal(flags.approvals, 0);
			});
		}
		const request = await ownData();
		const called = calls;
		await registration().execute({}, request.api, context);
		assert.equal(calls, called + 1, "the still-configured own-data server is ordinary");
		assert.equal(await marks(), undefined);
	});

	await t.test("the MCP dispatch seam refuses a replacement and retains the first check", async () => {
		reset();
		let replacement = 0;
		assert.throws(() => servers.wireBeforeDispatch(async () => { replacement++; return undefined; }), /MCP dispatch check is wired already/);
		const called = calls;
		await assert.rejects(registration().execute({}, invocation(mcpName).api, context), { message: denied });
		assert.equal(calls, called);
		assert.equal(replacement, 0);
	});

	await t.test("current, own, earlier, removed and look-over conversations; preview and fork fences", async () => {
		reset();
		assert.equal(await fork(42), FORK);
		assert.equal(await fork(41), FORK, "an earlier conversation of a current watcher cannot fork");
		assert.equal(await fork(40), undefined, "a pin cannot confer standing or taint an own conversation");
		assert.equal(await keptByFeature(40), undefined);
		await commit((tx) => markOutsideText(tx, WEB, 42));
		await commit((tx) => saveServers(tx, "web", []));
		assert.equal(await watcherIn(), true);
		assert.deepEqual([...(await keptByFeature(42))!], watcherBuiltins);
		await stage((_, tree) => { tree.teams[WEB]!.conversation = 43; tree.teams[WEB]!.earlier.push(42); delete tree.conversationTeams!["42"]; });
		assert.equal(await watcherIn(), false, "empty reasons do not erase retained taint");
		assert.equal(await keptByFeature(43), undefined);
		assert.deepEqual([...(await keptByFeature(42))!], []);
		assert.equal(await fork(42), FORK);
		await stage((_, tree) => { tree.teams[WEB]!.removedAt = 5; });
		assert.equal(await fork(42), FORK);
		assert.deepEqual([...(await keptByFeature(42))!], []);
		await stage((doc) => { doc.preview!.on = false; });
		for (const id of [41, 42, 43, 44, 90]) {
			assert.deepEqual([...(await keptByFeature(id))!], []);
			await mustRefuse(invocation("work", { action: "list" }, id, true), PREVIEW_OFF);
			assert.equal(await fork(id), PREVIEW_OFF);
		}
		for (const id of [10, 40, 999]) { assert.equal(await keptByFeature(id), undefined); assert.equal(await fork(id), undefined); }
		flags.badRead = true;
		try { assert.deepEqual([...(await keptByFeature(42))!], []); await mustRefuse(invocation("work", { action: "list" }), CHECK_FAILED); }
		finally { flags.badRead = false; }
	});

	await t.test("first team and prospective role change are checked against the committing source", async () => {
		reset([]);
		await stage((_, tree) => { tree.teams = {}; tree.members = {}; });
		await commit((tx) => saveServers(tx, "top", ["mail"], feature.agentSavingIn));
		// Set a declaration, then lose it after the first attempt at making a team has passed.
		await stage((doc) => { doc.ownData = { mail: 0 }; });
		flags.beforePublish = () => stage((doc) => { delete doc.ownData; });
		await assert.rejects(commit((tx) => putTeam(tx, row())), /Orchestrator has the tool server Mail/);
		assert.deepEqual((await snapshot(Teams)).projects[PROJECT].teams, {});
		await stage((doc) => { doc.ownData = { mail: 0 }; });
		await commit((tx) => putTeam(tx, row()));
		flags.beforePublish = () => commit((tx) => saveServers(tx, "member", ["other"], feature.agentSavingIn));
		await assert.rejects(commit(async (tx) => {
			const refused = await topRefusalIn(tx, PROJECT, "member");
			if (refused !== undefined) throw new Error(refused);
			(await tx.doc(Projects)).projects[PROJECT]!.orchestratorId = "member";
		}), /Member has the tool server Other/);
		assert.equal((await snapshot(Projects)).projects[PROJECT].orchestratorId, "top");
		await assert.rejects(commit((tx) => saveServers(tx, "top", ["mail", "other"], feature.agentSavingIn)), /Orchestrator has the tool server Other/);
	});

	await t.test("clearing top-team own data gives the configured server name, or the id without a resolver", async () => {
		reset([]);
		await commit((tx) => saveServers(tx, "top", ["mail"]));
		await stage((doc) => { doc.ownData = { mail: 0 }; });
		const name = (id: string) => servers.list().find((server) => server.id === id)?.name;
		const words = (server: string) => `Orchestrator has the tool server ${server}, which brings in outside text: say on the Mac that it reads only your data, or take it from Orchestrator, before making a lead.`;
		await commit(async (tx) => {
			assert.equal(await sourceRefusal(tx, PROJECT, name), undefined);
			await editTeams(tx, (doc) => { delete doc.ownData; });
			assert.equal(await sourceRefusal(tx, PROJECT, name), words("Mail"));
			assert.equal(await topRefusalIn(tx, PROJECT, "top"), words("Mail"));
			assert.equal(await sourceRefusal(tx, PROJECT), words("mail"));
		});
	});

	await t.test("source, tree, save, duplicate and restore retries refuse the whole commit", async () => {
		reset([]);
		flags.beforePublish = () => commit((tx) => putMember(tx, PROJECT, "member", WEB));
		await assert.rejects(commit((tx) => saveWake(tx, {}, true)), { message: SOURCE });
		assert.deepEqual((await snapshot(Wakeups)).items, {});
		await assert.rejects(commit((tx) => saveServers(tx, "web", ["mail"], feature.agentSavingIn)), { message: SOURCE });
		assert.deepEqual((await snapshot(Agents)).agents.web.mcpServers, []);
		reset([]);
		flags.beforePublish = () => commit((tx) => putTeam(tx, row(CHILD, { above: WEB })));
		await assert.rejects(commit((tx) => saveServers(tx, "web", ["mail"], feature.agentSavingIn)), { message: SOURCE });
		assert.deepEqual((await snapshot(Agents)).agents.web.mcpServers, []);
		reset([]);
		flags.beforePublish = () => commit((tx) => saveWake(tx, {}, true));
		await assert.rejects(commit((tx) => putTeam(tx, row(CHILD, { above: WEB }))), { message: TREE });
		assert.equal((await snapshot(Teams)).projects[PROJECT].teams[CHILD].above, PROJECT);
		reset([]);
		flags.beforePublish = () => commit((tx) => saveServers(tx, "web", ["mail"], feature.agentSavingIn));
		await assert.rejects(commit(async (tx) => {
			(await tx.doc(Agents)).agents.duplicate = profile("duplicate", "Duplicate");
			const refused = await teamFeature.agentDuplicatingIn!(tx, "web", "duplicate");
			if (refused !== undefined) throw new Error(refused);
		}), { message: TREE });
		assert.equal((await snapshot(Agents)).agents.duplicate, undefined);
		reset([]);
		await stage((_, tree) => { tree.teams[CHILD] = row(CHILD, { removedAt: 10, above: WEB }); });
		flags.beforePublish = () => commit((tx) => saveServers(tx, "web", ["mail"], feature.agentSavingIn));
		await assert.rejects(commit((tx) => putTeam(tx, row(CHILD, { above: WEB }))), { message: TREE });
		assert.equal((await snapshot(Teams)).projects[PROJECT].teams[CHILD].removedAt, 10);
	});

	await t.test("a mark committed while a fork is admitting wins over the copy", async () => {
		reset([]);
		flags.beforePublish = () => commit((tx) => markOutsideText(tx, WEB, 42));
		await assert.rejects(commit(async (tx) => {
			const refused = await feature.forkRefusalIn!(tx, 42);
			if (refused !== undefined) throw new Error(refused);
			(await tx.doc(Library)).conversations[92] = { projectId: PROJECT, access: "none" } as never;
		}), { message: FORK });
		assert.equal((await snapshot(Library)).conversations[92], undefined);
		assert.deepEqual((await snapshot(Teams)).projects[PROJECT].teams[WEB].outsideTextIn, [42]);
	});

	await t.test("stopping clears the MCP dispatch check", async () => {
		await servers.stop();
		assert.doesNotThrow(() => servers.wireBeforeDispatch(async () => undefined));
	});
});
