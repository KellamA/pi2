// The projects feature given a stand-in engine and host, with a real Inbox, so no engine is started: its place in
// FEATURES, what its list holds when no feature has wired into it (carryover.ts, projectrules.ts, orchestrator.ts;
// docs/projects.md, 12.1), and the helpers every project feature asks: `inProject`, `projectOf`, `requireSwitch`,
// `admit`, `addNews` and `addRule`. projects.ts (the test) drives the same feature through a real engine.

import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Host } from "../src/extensions.ts";
import { type Engine, FEATURES } from "../src/features.ts";
import { addRule, projectRules, type ProjectRulesDoc, projectRulesPrompt } from "../src/projectrules.ts";
import {
	addNews,
	admit,
	carryOverState,
	defaultProjectSettings,
	inProject,
	lastWords,
	type Project,
	type ProjectsDoc,
	projectOf,
	projects,
	Projects,
	requireSwitch,
	ruleTokens,
	type Start,
} from "../src/projects.ts";
import { reports } from "../src/reports.ts";
import { Agents, Inbox, Library, type Meta } from "../src/state.ts";
import { work } from "../src/work.ts";
import { until } from "./patience.ts";

function step(name: string): void {
	console.log(`ok  ${name}`);
}

// Its place in FEATURES (4.4): only the projects' own features come after it, with the Teams block last (15.14).
const epic = ["projects", "projectRules", "needs", "reports", "work", "github", "teams", "teamWorkFeature", "teamTool", "wakeups", "watchers"];
assert.ok(FEATURES.includes(projects));
assert.deepEqual(
	FEATURES.slice(FEATURES.indexOf(projects)).map((feature) => feature.name).filter((name) => !epic.includes(name)),
	[],
);
step("only the projects' own features follow the projects feature in FEATURES");

// The rules' greeting follows projects (4.4), independently of their section's place (6.1).
assert.equal(FEATURES[FEATURES.indexOf(projects) + 1], projectRules);
assert.ok(FEATURES.indexOf(projectRulesPrompt) < FEATURES.indexOf(projects));
assert.ok(FEATURES.indexOf(projectRules) < FEATURES.indexOf(reports));
step("the rules feature follows projects in the greetings; its prompt has a separate place");
assert.ok(FEATURES.indexOf(work) > FEATURES.indexOf(projectRules));
step("the work greeting follows the project and rule greetings");

const project = (id: string, extra: Partial<Project> = {}): Project => ({
	id,
	name: id,
	folder: null,
	repository: null,
	orchestratorId: `orchestrator-${id}`,
	conversation: null,
	earlier: [],
	settings: defaultProjectSettings("new"),
	createdAt: 1,
	updatedAt: 1,
	...extra,
});
const settings = defaultProjectSettings("new");
settings.withoutAsking.startAgents = false;
const stored: ProjectsDoc = {
	projects: {
		p1: project("p1", { settings }),
		p2: project("p2", { archivedAt: 2 }),
		p3: project("p3", { deletedAt: 3, settings }),
	},
	carry: { ranAt: null, backup: null, folders: {}, copies: {}, notes: {}, secrets: [] },
	news: {},
	nextNews: 1,
};
const meta = (projectId?: string, parent?: number): Meta => ({ title: "", createdAt: 1, updatedAt: 1, access: "ask", agentId: "a", ...(projectId === undefined ? {} : { projectId }), ...(parent === undefined ? {} : { parent }) });
const conversations: Record<string, Meta> = { 1: meta("p1"), 2: meta("p2"), 3: meta("p3"), 4: meta(), 5: meta("p1", 1), 6: { ...meta("p3"), agentId: "own" } };

const saved: Record<string, unknown> = {};
const broadcasts: any[] = [];
const engine = {
	harness: () => ({ snapshot: async () => structuredClone(stored), observeCommits: () => ({ detach() {} }) }),
	context: () => BACKGROUND_CONTEXT,
	setting: (key: string) => saved[key],
	saveSetting: (key: string, value: unknown) => void (saved[key] = value),
	broadcast: (message: unknown) => void broadcasts.push(message),
	log: () => {},
	agents: () => ({}),
} as unknown as Engine;
// Allow everything is on for every conversation: it answers ordinary approvals, never one a switch asks.
const inbox = new Inbox(async () => true);
const host = { inbox, agent: (id: string | undefined) => id === "own" ? { projectId: "p3" } : undefined, conversations: () => conversations, working: () => false, features: [] } as unknown as Host;
const feature = projects(host, engine);
await feature.start!();
const handlers = feature.handlers!;

// ---- inProject

assert.equal(inProject(1)?.id, "p1");
assert.equal(inProject(5)?.id, "p1", "a sub-chat is in its project");
assert.equal(inProject(2), undefined, "archived");
assert.equal(inProject(3), undefined, "deleted");
assert.equal(inProject(4), undefined, "in no project");
assert.equal(inProject(99), undefined, "unknown");
assert.equal(projectOf(2)?.id, "p2");
// Only template-backed conversations fall back to no project when it is deleted.
assert.equal(projectOf(3), undefined, "carried conversation of a deleted project");
assert.equal(projectOf(6)?.id, "p3", "the deleted project's own conversation still belongs to it");
assert.equal(inProject(6), undefined, "it does not get the deleted project's prompt or tools");
step("inProject and projectOf");

const listed = (await handlers["projects.list"]!({})) as any;
assert.deepEqual(
	listed.projects.map((row: any) => [row.id, row.folderMissing, row.ruleTokens, row.lastWords]),
	["p1", "p2", "p3"].map((id) => [id, false, { orchestrator: 0, agents: 0 }, null]),
);
step("the list, each project with its folder there and nothing wired in");

// ---- What the features that wire in give, without them

assert.equal(carryOverState(), null);
assert.deepEqual(ruleTokens("p1"), { orchestrator: 0, agents: 0 });
assert.equal(lastWords("p1"), null);
step("with nothing wired in, carryOver is null, ruleTokens zeros and lastWords null");

const start: Start = { by: { kind: "agent", agentId: "a", conversationId: 1 }, agentId: "b", agentName: "B", kind: "new", parent: 1, chat: null, work: null, title: null, task: "Do it", options: {} };
const admission = { tx: { doc: async (token: unknown) => token === Agents ? { agents: {} } : token === Library ? { conversations } : stored } as never, model: null };
assert.deepEqual(await admit(start, undefined, admission), { ok: true, note: "Plan limits: no reading of this plan's windows yet." });
assert.deepEqual(await admit({ ...start, by: { kind: "person" }, kind: "conversation", parent: null }, undefined, admission), { ok: true });
step("admit has nothing to count without a plan reading, and leaves starts outside projects alone");

// ---- requireSwitch

const api = { memo: async () => undefined } as never;
const ask = (conversationId: number, id: string, name: Parameters<typeof requireSwitch>[1]) =>
	requireSwitch({ conversationId, id, callId: `call-${id}`, tool: "delegate", arguments: { agent: "B" }, api, context: BACKGROUND_CONTEXT }, name, `Start B on “${id}”.`);
assert.deepEqual(await ask(4, "t1", "startAgents"), { ok: true, by: "switch" }, "in no project, nothing is asked");
assert.deepEqual(await ask(3, "t0", "startAgents"), { ok: true, by: "switch" }, "nor in a template conversation carried into a project since deleted");
assert.deepEqual(await ask(1, "t2", "fileWork"), { ok: true, by: "switch" }, "a switch that is on asks nothing");
assert.equal(inbox.list().length, 0);
const answered = async (conversationId: number, id: string, answer: string) => {
	const result = ask(conversationId, id, "startAgents");
	const item = await until(`the question ${id}`, () => inbox.get(id));
	assert.equal(item.kind, "approval");
	assert.equal(item.projectSwitch, "startAgents");
	assert.equal(item.question, `Start B on “${id}”.`);
	assert.equal(item.conversationId, conversationId);
	inbox.answer(id, answer);
	return result;
};
assert.deepEqual(await answered(1, "t3", "once"), { ok: true, by: "approval", receipt: { task: "t3", call: "call-t3", conversation: 1, name: "startAgents" } }, "asked although Allow everything is on, and allowed once");
const denied = await answered(5, "t4", "deny");
assert.equal(denied.ok, false);
assert.match((denied as { reason: string }).reason, /declined/);
assert.deepEqual(await answered(1, "t5", "once"), { ok: true, by: "approval", receipt: { task: "t5", call: "call-t5", conversation: 1, name: "startAgents" } });
// An ordinary approval in the same conversation is still answered by Allow everything, as before.
assert.equal(await inbox.ask({ id: "t7", kind: "approval", conversationId: 1, callId: "c7", tool: "bash", arguments: {}, question: null, createdAt: 1 }, api, BACKGROUND_CONTEXT), "once");
step("requireSwitch asks only for a switch that is off, in a project, whatever Allow everything says");

// ---- addNews

const doc: ProjectsDoc = structuredClone(stored);
const tx = { doc: async () => doc } as never;
const first = await addNews(tx, "p1", { kind: "report", text: "Scout finished.", ref: "12", at: 5 });
assert.deepEqual(first, { id: "w1", at: 5, kind: "report", text: "Scout finished.", ref: "12" });
const second = await addNews(tx, "p1", { kind: "message", text: "The person wrote to Forge.", ref: "13", keep: true });
assert.equal(second.id, "w2");
assert.equal(second.keep, true);
await addNews(tx, "p3", { kind: "change", text: "Deleted, still stored.", ref: "c1" });
assert.deepEqual(doc.news.p1!.map((news) => news.id), ["w1", "w2"]);
assert.deepEqual(doc.news.p3!.map((news) => news.id), ["w3"]);
assert.equal(doc.nextNews, 4);
await assert.rejects(addNews(tx, "p9", { kind: "work", text: "x", ref: "1" }), { message: "Unknown project: p9" });
assert.equal(doc.nextNews, 4);
step("addNews stores news by project, oldest first, each with an id of its own; orchestrator.ts delivers it");

// The handler of an accepted proposal (changes.ts) and `project_rules` call addRule in their own commits, with their
// attribution; the rules feature has no request for proposing one.
const rulesDoc: ProjectRulesDoc = { projects: {} };
const rulesTx = { doc: async (token: unknown) => token === Projects ? doc : rulesDoc } as never;
const addedBy = { kind: "proposal", agentId: "a", conversationId: 1, need: "n1" } as const;
const add = (id: string) => addRule(rulesTx, id, { text: " Keep this. ", binds: "everyone", addedBy });
const rule = await add("p1");
assert.deepEqual(rule, { id: "r1", text: "Keep this.", binds: "everyone", addedBy, createdAt: rule.createdAt, updatedAt: rule.createdAt });
assert.deepEqual(rulesDoc.projects.p1, { rules: [rule], next: 2 });
assert.equal(projectRules(host, engine).handlers?.["projects.rules.propose"], undefined);
step("addRule appends in the caller's transaction and keeps its attribution; proposing a rule is no request");
