// Needs you (#462, docs/projects.md 3.9), without an engine: `claim`, `putNeed`, `withdrawNeed`, `onAnswer` and the list
// as sent, against a stand-in engine and host with a real Inbox and a stand-in harness whose commits run one at a time,
// as pi durable's do, and change nothing when they throw. needs.ts (the test) drives the same through a real engine.
//
// Until a stored kind has its handler, an answer is refused and the item stays waiting. Stand-in handlers exercise
// claim's preparation seam; the real limit handler tests that a prepared assignment stays bound to its exact card.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { test } from "node:test";
import { type ConversationId, defineDoc, LiveDoc, type TaskId, type Tx } from "@earendil-works/pi-durable";
import type { Host } from "../src/extensions.ts";
import { type Engine, FEATURES } from "../src/features.ts";
import { allowEvidenceDoc, answerText, type ArriveLeadAnswerIn, checkAnswer, type CommittedEvidence, claim, claimAsLead, defineNeedKind, expireLeadWords, GONE, humanNeedItems, leadAnswerArrivalIn, leadAnsweredIn, leadAnsweredPart, leadAnswerRefreshIn, listLeadNeedsIn, type NeedItem, type NeedKindDefinition, needItems, needs, Needs, type NeedsDoc, type NeedDeviceProof, needsIn, leadAnswerSiteIn, leadNeedIn, onAnswer, onPrepare, personOnlyCardCountsIn, personOnlyCardFactsIn, personOnlyCardsIn, personOnlyReaderIn, personOnlyStateCardsIn, putNeed, putTeamNeed, registeredNeedItems, type StoredNeed, storedNeeds, type TeamCardOrigin, teamAnswerAction, teamsNeedItems, teamsNeedsYouTool, withdrawNeed } from "../src/needs.ts";
import { defaultProjectSettings, type Project, Projects, projects, type Start } from "../src/projects.ts";
import { installLimitAnswers, onLimitAssignment } from "../src/projectlimitstarts.ts";
import { type AgentProfile, Agents, Inbox, type InboxItem, Library, type Meta } from "../src/state.ts";
import { type CardOrigin, leadNeedRefusal, type PersonOnlyCardFacts, personOnlyCardFor, personOnlyCardsFor } from "../src/needstree.ts";
import { putMember, putTeam, teams, Teams, type TeamsDoc, type TeamsEvent, teamsEventIn, type TeamsRow, type TeamsViewer, wireRetainedLookOver, wireTeamsPartIn, wireWatcher } from "../src/teams.ts";
import { maskForDevice, type TeamActionHandler, type TeamCaller, type TeamWriteSite } from "../src/teamtool.ts";
import { arriveIn, Wakes, wakes as wakesFeature } from "../src/wakes.ts";
import { until } from "./patience.ts";
import { lead, otherLead, otherTeam, otherTeamFixture, projectId, projectIn, team, teamFixture, top as orchestratorAgent, withWakeStore } from "./wakefixtures.ts";

function step(name: string): void {
	console.log(`ok  ${name}`);
}

// Its place in FEATURES: after projects, so its greeting comes after the projects' (4.4).
assert.ok(FEATURES.indexOf(projects) < FEATURES.indexOf(needs));
step("the needs feature comes after projects in FEATURES");

// #1383, P5g-1h: an owner reads only the documents engine modules opted in, by their very tokens, each frozen whole and
// unable to migrate, before any list is read. Opted in here at load, as an owning module would, with Needs and Teams
// frozen as their own modules would freeze them. Whatever is refused runs nothing of its token, and opts in nothing.
/** A proxy that records each of its traps that runs, in `ran`, and otherwise does what its target does. */
function traced<T extends object>(name: string, target: T, ran: string[]): T {
	const traps = ["apply", "construct", "defineProperty", "deleteProperty", "get", "getOwnPropertyDescriptor", "getPrototypeOf", "has", "isExtensible", "ownKeys", "preventExtensions", "set", "setPrototypeOf"] as const;
	return new Proxy(target, Object.fromEntries(traps.map((trap) => [trap, (...given: unknown[]) => {
		ran.push(`${name}.${trap}`);
		return (Reflect[trap] as (...args: unknown[]) => unknown)(...given);
	}])) as ProxyHandler<T>);
}
const OwnerEvidence = Object.freeze(defineDoc(Object.freeze({ kind: "test.ownerEvidence", version: 1, scope: "session" as const, initial: () => ({ made: true }), checkpointWhen: () => true })));
const optInRan: string[] = [];
const optInRefused: [string, unknown][] = (() => {
	const definition = (more: Record<string, unknown> = {}) => ({ kind: "test.optedIn", version: 1, scope: "session", initial: () => ({ made: true }), checkpointWhen: () => true, ...more });
	const frozenToken = (given: object) => Object.freeze({ definition: Object.freeze(given) });
	const inheritsMigrate = Object.freeze(Object.assign(Object.create({ migrate: () => ({}) }) as object, definition()));
	return [
		["an unfrozen token", { definition: Object.freeze(definition()) }],
		["an unfrozen definition", Object.freeze({ definition: definition() })],
		["a token whose definition is a getter", Object.freeze({ get definition() { optInRan.push("definition getter"); return Object.freeze(definition()); } })],
		["a definition whose version is a getter", frozenToken(Object.defineProperty(definition(), "version", { enumerable: true, get: () => { optInRan.push("version getter"); return 1; } }))],
		["a proxy of a frozen token", traced("token", frozenToken(definition()), optInRan)],
		["a frozen token of a proxied definition", Object.freeze({ definition: traced("definition", Object.freeze(definition()), optInRan) })],
		["a definition that migrates", frozenToken(definition({ migrate: () => ({}) }))],
		["a definition that inherits a migration", Object.freeze({ definition: inheritsMigrate })],
		["a family", frozenToken(definition({ family: true }))],
		["a conversation document", frozenToken(definition({ scope: "conversation", history: "latest", fork: "current" }))],
		["a task document", frozenToken(definition({ scope: "task" }))],
		["version 0", frozenToken(definition({ version: 0 }))],
		["a blank kind", frozenToken(definition({ kind: " " }))],
		["a token with more than its definition", Object.freeze({ definition: Object.freeze(definition()), more: true })],
		["a definition alone", Object.freeze(definition())],
		["a second token of a kind opted in, frozen, by the same name and version", Object.freeze(defineDoc(Object.freeze({ ...Teams.definition })))],
		["Teams' own definition in a token of its own", Object.freeze({ definition: Teams.definition })],
		["null", null], ["text", "pi2.teams"],
	];
})();
for (const token of [Needs, Teams]) {
	Object.freeze(token.definition);
	Object.freeze(token);
}
for (const token of [Needs, Teams, OwnerEvidence]) allowEvidenceDoc(token as never);
for (const [name, token] of optInRefused) assert.throws(() => allowEvidenceDoc(token as never), TypeError, `${name}: refused`);
assert.deepEqual(optInRan, [], "no getter or trap of a token refused ran");
for (const token of [Needs, Teams, OwnerEvidence]) allowEvidenceDoc(token as never);
step("owners' documents are opted in by their frozen tokens alone; any other is refused without running anything of it");

// ---- A stand-in harness: documents by kind; one commit at a time; a commit that throws changes nothing

const docs = new Map<string, any>();
const observers: { advance: (observation: any) => void }[] = [];
let commits = 0;
let opened = 0;
let storeFailure: Error | undefined;
let claimTrace: string[] | undefined;
let notifying = false;
let chain: Promise<unknown> = Promise.resolve();
const harness = {
	snapshot: async (token: any) => {
		if (!notifying && token === Needs) claimTrace?.push("reload");
		return docs.has(token.definition.kind) ? structuredClone(docs.get(token.definition.kind)) : undefined;
	},
	commit: <T>(edit: (tx: Tx) => Promise<T>): Promise<T> => {
		opened++;
		const run = chain.then(async () => {
			const working = new Map<string, any>();
			const tx = {
				doc: async (token: any) => {
					const kind = token.definition.kind as string;
					if (!working.has(kind)) working.set(kind, structuredClone(docs.get(kind) ?? token.definition.initial()));
					return working.get(kind);
				},
				hasDoc: async (token: any) => working.has(token.definition.kind) || docs.has(token.definition.kind),
			} as unknown as Tx;
			const value = await edit(tx);
			if (storeFailure !== undefined) {
				const error = storeFailure;
				storeFailure = undefined;
				throw error;
			}
			for (const [kind, doc] of working) docs.set(kind, doc);
			commits += 1;
			claimTrace?.push("stored");
			notifying = true;
			try {
				for (const observer of observers) observer.advance({ changes: [...working.keys()].map((kind) => ({ type: "document", record: { kind } })) });
			} finally {
				// The reads the observers queued for just after advance run first, and are theirs, not the claim's.
				queueMicrotask(() => { notifying = false; });
			}
			return value;
		});
		chain = run.catch(() => {});
		return run;
	},
	observeCommits: (observer: { advance: (observation: any) => void }) => {
		observers.push(observer);
		return { detach() {} };
	},
};

const project = (id: string, extra: Partial<Project> = {}): Project => ({
	id,
	name: id,
	folder: null,
	repository: null,
	orchestratorId: `orchestrator-${id}`,
	conversation: 1,
	earlier: [],
	settings: defaultProjectSettings("new"),
	createdAt: 1,
	updatedAt: 1,
	...extra,
});
docs.set("pi2.projects", {
	projects: { p1: project("p1"), p2: project("p2", { conversation: 2 }), gone: project("gone", { deletedAt: 3 }) },
	carry: { ranAt: null, backup: null, folders: {}, copies: {}, notes: {}, secrets: [] },
	news: {},
	nextNews: 1,
});
const meta = (title: string, extra: Partial<Meta> = {}): Meta => ({ title, createdAt: 1, updatedAt: 1, access: "ask", agentId: "orchestrator-p1", ...extra });
const conversations: Record<string, Meta> = {
	1: meta("Plan", { projectId: "p1" }),
	2: meta("Other", { projectId: "p2", agentId: "orchestrator-p2" }),
	3: meta("Sub", { projectId: "p1", parent: 1 }),
	4: meta("Loose", { agentId: "forge" }),
};
const agents = { "orchestrator-p1": { id: "orchestrator-p1", name: "Orchestrator" }, "orchestrator-p2": { id: "orchestrator-p2", name: "Planner" }, forge: { id: "forge", name: "Forge" } };

const saved: Record<string, unknown> = {};
const broadcasts: any[] = [];
const logged: unknown[][] = [];
const engine = {
	harness: () => harness,
	context: () => BACKGROUND_CONTEXT,
	setting: (key: string) => saved[key],
	saveSetting: (key: string, value: unknown) => void (saved[key] = value),
	broadcast: (message: unknown) => void broadcasts.push(message),
	log: (...words: unknown[]) => void logged.push(words),
	agents: () => agents,
	library: () => ({ conversations }),
} as unknown as Engine;
// Allow everything is on for every conversation: it answers ordinary approvals, and nothing else.
const inbox = new Inbox(async () => true);
const features: any[] = [];
const host = { inbox, conversations: () => conversations, working: () => false, features } as unknown as Host;
const projectsFeature = projects(host, engine);
const needsFeature = needs(host, engine);
features.push(projectsFeature, needsFeature);
inbox.onChange = () => needsFeature.inboxChanged?.();
await projectsFeature.start!();
await needsFeature.start!();
const handlers = { ...projectsFeature.handlers!, ...needsFeature.handlers! };
const lastNeeds = () => broadcasts.filter((message) => message.event === "needs").at(-1)?.items as NeedItem[];

// ---- Nothing waiting

assert.deepEqual(needsFeature.greeting!(), [{ event: "needs", items: [] }]);
assert.equal(docs.has("pi2.needs"), false, "nothing is written at start");
step("with nothing waiting, the empty needs event, and nothing written");

// ---- The Inbox in the list: approvals and ask_user questions, as they wait

const api = { memo: async () => undefined } as never;
const asked = (item: Partial<InboxItem> & { id: string }) =>
	inbox.ask({ kind: "approval", conversationId: 1, callId: `call-${item.id}`, tool: "bash", arguments: { command: "make" }, question: null, createdAt: Number(item.id), ...item }, api, BACKGROUND_CONTEXT);
// Allow everything answers an approval without showing it, as before; a question and a switch's approval it does not.
assert.equal(await asked({ id: "1" }), "once");
const question = asked({ id: "10", kind: "question", tool: "ask_user", question: "Which branch?", conversationId: 4 });
const approval = asked({ id: "11", projectSwitch: "merge", tool: "work", question: "Merge #3." });
await until("both shown", () => inbox.list().length === 2);
const shown = needItems();
assert.deepEqual(shown, [
	{
		id: "10",
		projectId: null,
		conversationId: 4,
		rootConversationId: 4,
		title: "Loose",
		rootTitle: "Loose",
		agentId: "forge",
		agentName: "Forge",
		blocking: true,
		createdAt: 10,
		kind: "question",
		question: "Which branch?",
	},
	{
		id: "11",
		projectId: "p1",
		conversationId: 1,
		rootConversationId: 1,
		title: "Plan",
		rootTitle: "Plan",
		agentId: "orchestrator-p1",
		agentName: "Orchestrator",
		blocking: true,
		createdAt: 11,
		kind: "approval",
		tool: "work",
		arguments: { command: "make" },
		question: "Merge #3.",
		projectSwitch: "merge",
		answers: ["once", "deny"],
	},
]);
assert.deepEqual(lastNeeds(), shown, "the needs event is sent as the Inbox changes");
step("approvals and ask_user questions are in the list, blocking, with projectSwitch and the answers they take");

// ---- claim for the Inbox: the old routes' checks, one answer only

await assert.rejects(claim("11", { kind: "approval", decision: "always" }), { message: "This can only be allowed once, or denied: the project's settings ask each time" });
await assert.rejects(claim("11", { kind: "approval", decision: "rule" }), { message: "That request did not offer an allowed command" });
await assert.rejects(claim("11", { kind: "question", text: "yes" }), { message: "This is a request for approval, not a question" });
await assert.rejects(claim("10", { kind: "approval", decision: "once" }), { message: "This is a question, not a request for approval" });
assert.equal(inbox.list().length, 2, "a refused answer leaves the item waiting");
// A stored question's preparer must not see an answer to an Inbox question.
onPrepare("question", () => assert.fail("the Inbox does not use stored-need preparation"));
// Two answers at once, by two routes: the first is taken, the second finds it gone and changes nothing.
const both = await Promise.allSettled([claim("11", { kind: "approval", decision: "deny" }), claim("11", { kind: "approval", decision: "once" })]);
assert.equal(both[0].status, "fulfilled");
assert.equal(both[1].status, "rejected");
assert.equal((both[1] as PromiseRejectedResult).reason.message, GONE);
assert.equal(await approval, "deny");
await claim("10", { kind: "question", text: "main" });
assert.equal(await question, "main");
await assert.rejects(claim("10", { kind: "question", text: "again" }), { message: GONE });
onPrepare("question", () => undefined);
await until("the list empty again", () => inbox.list().length === 0 && lastNeeds().length === 0);
step("claim answers the Inbox's calls once, with the old routes' checks, and refuses the wrong kind");

// What each approval offers, as the Inbox's card does. Allow everything would answer these at once, so an Inbox with it
// off stands in.
const plain = new Inbox(async () => false);
(host as { inbox: Inbox }).inbox = plain;
const offered = async (item: Partial<InboxItem> & { id: string }) => {
	const waiting = plain.ask({ kind: "approval", conversationId: 4, callId: `c${item.id}`, tool: "bash", arguments: {}, question: null, createdAt: Number(item.id), ...item }, api, BACKGROUND_CONTEXT);
	await until(`approval ${item.id}`, () => plain.get(item.id));
	return { answers: (needItems().find((one) => one.id === item.id) as Extract<NeedItem, { kind: "approval" }>).answers, waiting };
};
const shell = await offered({ id: "20", rule: { words: ["make"], folder: "/tmp" } });
assert.deepEqual(shell.answers, ["once", "rule", "always", "deny"]);
const schedule = await offered({ id: "21", tool: "schedule_task" });
assert.deepEqual(schedule.answers, ["once", "deny"]);
const page = await offered({ id: "22", tool: "browser" });
assert.deepEqual(page.answers, ["once", "deny"]);
const site = await offered({ id: "23", tool: "browser", site: "example.com" });
assert.deepEqual(site.answers, ["once", "always", "deny"]);
await claim("20", { kind: "approval", decision: "rule" });
assert.equal(await shell.waiting, "rule");
// "always" where the card does not offer it is passed on as before: the tool takes it as once (selfschedule.ts, extensions.ts).
for (const id of ["21", "22", "23"]) await claim(id, { kind: "approval", decision: "always" });
assert.deepEqual(await Promise.all([schedule.waiting, page.waiting, site.waiting]), ["always", "always", "always"]);
(host as { inbox: Inbox }).inbox = inbox;
step("an approval takes Always Allow where the Inbox offers it, and an allowed command where one was offered");

// ---- Stored needs: put, listed, answered, withdrawn

let need!: StoredNeed;
await harness.commit(async (tx) => {
	need = await putNeed(tx, { kind: "decision", projectId: "p1", conversationId: 1, callId: "call-a", question: "Merge now or after the release?", choices: [{ id: "c1", label: "Now" }, { id: "c2", label: "After the release" }], words: false, createdAt: 30 });
});
assert.equal(need.id, "n1");
// The call run again after a crash finds the one it put.
const again = await harness.commit((tx) => putNeed(tx, { kind: "question", projectId: "p1", conversationId: 1, callId: "call-a", question: "Something else?" }));
assert.equal(again.id, "n1");
await assert.rejects(harness.commit((tx) => putNeed(tx, { kind: "question", projectId: "gone", conversationId: 1, callId: null, question: "?" })), { message: "Unknown project: gone" });
await assert.rejects(harness.commit((tx) => putNeed(tx, { kind: "question", projectId: "p9", conversationId: 1, callId: null, question: "?" })), { message: "Unknown project: p9" });
const start: Start = { by: { kind: "agent", agentId: "orchestrator-p1", conversationId: 1 }, agentId: "b", agentName: "B", kind: "new", parent: 1, chat: null, work: null, title: null, task: "Do it", options: {} };
const put = (given: any): Promise<StoredNeed> => harness.commit((tx) => putNeed(tx, given));
const q = await put({ kind: "question", projectId: "p2", conversationId: 2, callId: "call-b", question: "Which colour?", createdAt: 31 });
const reach = await put({ kind: "reach", projectId: "p1", conversationId: 1, callId: null, change: { summary: "Let Forge run commands without asking (Full access)", target: { kind: "agent", id: "forge" }, fields: [{ name: "access", before: "ask", after: "full" }], op: {} }, why: "To run the tests", createdAt: 32 });
const rule = await put({ kind: "rule", projectId: "p1", conversationId: 1, callId: null, text: "Run the tests first.", binds: "everyone", why: null, createdAt: 33 });
const limit = await put({ kind: "limit", projectId: "p1", conversationId: 1, callId: null, start, limit: { id: "r1", limit: "dailySpend", reason: "Over", provider: null, window: null, used: 21, max: 20, resetsAt: null }, createdAt: 34 });
await until("the stored needs read back", () => storedNeeds().length === 5);
assert.deepEqual(
	storedNeeds().map((one) => [one.id, one.kind]),
	[["n1", "decision"], ["n2", "question"], ["n3", "reach"], ["n4", "rule"], ["n5", "limit"]],
);
const items = needItems();
assert.deepEqual(items[0], {
	id: "n1",
	projectId: "p1",
	conversationId: 1,
	rootConversationId: 1,
	title: "Plan",
	rootTitle: "Plan",
	agentId: "orchestrator-p1",
	agentName: "Orchestrator",
	blocking: false,
	createdAt: 30,
	kind: "decision",
	question: "Merge now or after the release?",
	choices: [{ id: "c1", label: "Now" }, { id: "c2", label: "After the release" }],
	words: false,
});
assert.equal(items[1]!.projectId, "p2");
assert.equal(items[1]!.agentName, "Planner");
assert.deepEqual(items.map((one) => one.kind), ["decision", "question", "reach", "rule", "limit"]);
assert.ok(items.every((one) => !("callId" in one)), "the call id is the engine's own");
assert.deepEqual(lastNeeds(), items);
step("putNeed stores each kind, once per call; the list sends each as its own union, not blocking, oldest first");

// Answers checked against the item, which stays when one is refused.
await assert.rejects(claim("n1", { kind: "question", text: "Now" }), { message: "This is a decision, not a question" });
await assert.rejects(claim("n1", { kind: "decision", choice: "c9" }), { message: "There is no choice c9 in this decision" });
await assert.rejects(claim("n1", { kind: "decision", text: "Whenever" }), { message: "This decision takes one of its choices, not an answer in words" });
// With no handler registered for their kinds, nothing can act on them: refused, and left waiting.
await assert.rejects(claim(reach.id, { kind: "reach", allow: true }), { message: "pi² cannot act on an answer to a request for more reach yet" });
await assert.rejects(claim(rule.id, { kind: "rule", accept: true }), { message: "pi² cannot act on an answer to a proposed rule yet" });
await assert.rejects(claim(limit.id, { kind: "limit", start: true }), { message: "pi² cannot act on an answer to a start held back by a limit yet" });
assert.equal(storedNeeds().length, 5);
step("an answer of the wrong kind or choice is refused, and so is one to a kind with no handler registered");

// A question or decision answered: a wake of the kind `answer`, stored in the same commit, for the conversation that asked.
await claim("n1", { kind: "decision", choice: "c2" });
assert.equal(storedNeeds().some((one) => one.id === "n1"), false);
const arrived = docs.get("pi2.wakes").arrived["1"];
assert.deepEqual(
	arrived.map(({ at: _, ...item }: any) => item),
	[{ key: "answer:n1", kind: "answer", ref: "n1", label: "the question “Merge now or after the release?”", ended: "was answered", text: "The person answered your question “Merge now or after the release?”: After the release." }],
);
await assert.rejects(claim("n1", { kind: "decision", choice: "c1" }), { message: GONE });
await claim(q.id, { kind: "question", text: "Blue, like the sea\nor the sky" });
assert.equal(docs.get("pi2.wakes").arrived["2"][0].text, "The person answered your question “Which colour?”:\n\nBlue, like the sea\nor the sky");
assert.equal(answerText("Go?", "Yes!"), "The person answered your question “Go?”: Yes!");
step("a question or decision answered wakes the conversation that asked, with the answer, once");

// What a kind's handler is given, and may do: keep the item (changed), or take it, with something once stored.
const calls: string[] = [];
let keepIt = true;
onAnswer("limit", async (_tx, card, answer) => {
	calls.push(`${card.id}:${answer.start}`);
	if (keepIt) {
		card.limit.used = 22;
		return { keep: true };
	}
	return { after: async () => void calls.push("after") };
});
await claim(limit.id, { kind: "limit", start: true });
assert.equal(storedNeeds().find((one) => one.id === limit.id)?.kind, "limit");
assert.equal((storedNeeds().find((one) => one.id === limit.id) as Extract<StoredNeed, { kind: "limit" }>).limit.used, 22, "kept as the handler changed it");
keepIt = false;
const twice = await Promise.allSettled([claim(limit.id, { kind: "limit", start: false }), claim(limit.id, { kind: "limit", start: true })]);
assert.deepEqual(twice.map((one) => one.status), ["fulfilled", "rejected"]);
assert.deepEqual(calls, ["n5:true", "n5:false", "after"], "the handler ran once for the two answers");
onAnswer("rule", async () => {
	throw new Error("That rule is already there");
});
const before = commits;
await assert.rejects(claim(rule.id, { kind: "rule", accept: true, text: "Run the tests first, always." }), { message: "That rule is already there" });
assert.ok(storedNeeds().some((one) => one.id === rule.id), "a handler that throws leaves the item waiting");
assert.equal(commits, before, "and nothing was stored");
step("onAnswer: a handler runs once inside the commit that takes the item, may keep it, and refuses by throwing");

// Withdrawn: by withdrawNeed, by its conversation archived or deleted, by its project deleted.
const taken = await harness.commit((tx) => withdrawNeed(tx, reach.id));
assert.equal(taken?.id, reach.id);
assert.equal(await harness.commit((tx) => withdrawNeed(tx, reach.id)), undefined);
await until("withdrawn", () => !storedNeeds().some((one) => one.id === reach.id));
await assert.rejects(claim(reach.id, { kind: "reach", allow: false }), { message: GONE });
const sub = await put({ kind: "question", projectId: "p1", conversationId: 3, callId: null, question: "From a sub-chat's root?" });
conversations["1"] = { ...conversations["1"]!, archivedAt: 50 };
needsFeature.putAwayChanged!();
await until("the archived conversation's needs withdrawn", () => !storedNeeds().some((one) => one.id === rule.id || one.id === sub.id));
delete conversations["1"]!.archivedAt;
const other = await put({ kind: "question", projectId: "p2", conversationId: 2, callId: null, question: "Still there?" });
await harness.commit(async (tx) => {
	((await tx.doc({ definition: { kind: "pi2.projects" } } as never)) as any).projects.p2.deletedAt = 60;
});
await until("the deleted project's needs withdrawn", () => !storedNeeds().some((one) => one.id === other.id));
assert.deepEqual(storedNeeds(), []);
step("withdrawn by withdrawNeed, with its conversation archived or deleted, and with its project deleted");

// ---- The answer's shape, as a request gives it

assert.deepEqual(checkAnswer({ kind: "decision", choice: "c1" }), { kind: "decision", choice: "c1" });
assert.deepEqual(checkAnswer({ kind: "rule", accept: true, binds: "orchestrator" }), { kind: "rule", accept: true, binds: "orchestrator" });
for (const [given, message] of [
	[null, "answer must be an object with a kind"],
	[{ kind: "maybe" }, "Unknown kind of answer: maybe"],
	[{ kind: "approval", decision: "sometimes" }, "decision must be once, always, rule or deny"],
	[{ kind: "question", text: "   " }, "The answer is empty"],
	[{ kind: "question", text: "x".repeat(20_001) }, "An answer can be 20,000 characters at most; this one is 20,001"],
	[{ kind: "decision", choice: "c1", text: "and words" }, "Give either a choice or an answer in words, not both"],
	[{ kind: "decision" }, "Give a choice, or an answer in words"],
	[{ kind: "reach", allow: "yes" }, "allow must be true or false"],
	[{ kind: "rule", accept: true, binds: "someone" }, "binds must be orchestrator or everyone"],
	[{ kind: "limit" }, "start must be true or false"],
] as const) {
	assert.throws(() => checkAnswer(given), { message });
}
step("an answer's shape is checked by its kind");

// ---- Who is offered needs_you (5.1)

const offeredTo = (agent: object, subChat: boolean, access: "none" | "ask" = "ask") => needsFeature.toolNames!(access, agent as never, { subChat });
assert.deepEqual(offeredTo({ projectId: "p1" }, false), ["needs_you"]);
assert.deepEqual(offeredTo({ projectId: "p1" }, false, "none"), ["needs_you"], "whatever its access");
assert.deepEqual(offeredTo({ projectId: "p1" }, true), ["needs_you"], "in a sub-chat too, which keeps ask_user as well (#507)");
assert.deepEqual(offeredTo({}, true), [], "not in a sub-chat of an agent of no project");
assert.deepEqual(offeredTo({}, false), [], "not to an agent of no project");
assert.deepEqual(offeredTo({ projectId: "p2" }, false), [], "not in a deleted project");
step("needs_you is offered to a project agent's conversations and their sub-chats, not outside a project");

// The team variant is registered beside the flat tool, under its name, for the engine to swap in only where teams are on
// (15.10, 15.14); the flat tool is the one in the registry, with no for_person and no Teams sentence.
{
	const [flat] = needsFeature.tools!;
	const [variant] = needsFeature.teamTools ?? [];
	assert.deepEqual([needsFeature.tools!.map((tool) => tool.name), needsFeature.teamTools?.map((tool) => tool.name)], [["needs_you"], ["needs_you"]]);
	assert.ok(!JSON.stringify(flat!.parameters).includes("for_person") && !flat!.description.includes("with teams"), "the flat tool as it was");
	assert.ok(JSON.stringify(variant!.parameters).includes("for_person") && variant!.description.startsWith(`${flat!.description}\n`), "the variant: the flat words and one sentence more");
}
step("needs_you's team variant is the needs feature's team tool, beside the flat tool, under the same name");

// ---- needs.list: of one project, and an unknown one refused

await put({ kind: "question", projectId: "p1", conversationId: 1, callId: null, question: "Kept?" });
assert.equal(((await handlers["needs.list"]!({ projectId: "p1" })) as { items: NeedItem[] }).items.length, 1);
await assert.rejects(handlers["needs.list"]!({ projectId: "p9" }), { message: "Unknown project: p9" });
step("needs.list of one project; an unknown project refused");

// ---- A flat assignment's repository is kept, not sent (#1694)

{
	const reading = { id: "r1694", limit: "dailySpend", reason: "Over", provider: null, window: null, used: 21, max: 20, resetsAt: null } as const;
	const assign = { ...start, kind: "assign", work: 7 } as const;
	const held = { github: "gh:Acme/Shop", own: "pi2:p1", team: "pi2:t-1694" };
	const cards = await harness.commit(async (tx) => {
		const rows: Record<string, StoredNeed> = {};
		for (const [name, list] of Object.entries(held)) {
			rows[name] = await putNeed(tx, { kind: "limit", projectId: "p1", conversationId: 1, callId: null, start: { ...assign, list }, limit: reading, createdAt: 40 });
		}
		return rows;
	});
	const ids = Object.values(cards).map(({ id }) => id);
	await until("the cards read back", () => ids.every((id) => storedNeeds().some((one) => one.id === id)) && ids.every((id) => lastNeeds().some((one) => one.id === id)));
	await harness.commit(async (tx) => { ((await needsIn(tx)).items[cards.github!.id] as Extract<StoredNeed, { kind: "limit" }>).confirmed = [reading]; });
	await until("the confirmation read back", () => storedNeeds().some((one) => one.id === cards.github!.id && one.kind === "limit" && one.confirmed !== undefined));
	const storedJSON = JSON.stringify(docs.get("pi2.needs").items);
	const sentStart = (items: readonly NeedItem[], id: string) => (items.find((one) => one.id === id) as Extract<NeedItem, { kind: "limit" }>).start;
	const listed = ((await handlers["needs.list"]!({ projectId: "p1" })) as { items: NeedItem[] }).items;
	const greeted = (needsFeature.greeting!()[0] as { items: NeedItem[] }).items;
	for (const [what, items] of [["needItems", needItems()], ["needs.list", listed], ["the greeting", greeted]] as const) {
		const github = sentStart(items, cards.github!.id);
		assert.deepEqual(github, assign, `${what}: the repository is left out, the rest of the start sent`);
		assert.ok(!("list" in github), `${what}: no list field`);
		assert.ok(!("confirmed" in items.find((one) => one.id === cards.github!.id)!), `${what}: confirmations stay private`);
		assert.equal(sentStart(items, cards.own!.id).list, held.own, `${what}: a project's own list as before`);
		assert.equal(sentStart(items, cards.team!.id).list, held.team, `${what}: a team's list as before`);
		assert.equal(items.find((one) => one.id === cards.team!.id)!.projectId, "p1", `${what}: the team's card framed in its project`);
	}
	assert.deepEqual(sentStart(await until("the event sent", () => lastNeeds()), cards.github!.id), assign, "the needs event too");
	assert.equal(JSON.stringify(docs.get("pi2.needs").items), storedJSON, "projecting changed nothing stored");
	const kept = storedNeeds().find((one) => one.id === cards.github!.id);
	assert.ok(kept?.kind === "limit" && kept.start.list === held.github && kept.confirmed?.length === 1, "the store keeps the list and the confirmation");
	const given: (string | undefined)[] = [];
	onAnswer("limit", async (_tx, card) => { given.push(card.start.list); return undefined; });
	for (const id of ids) await claim(id, { kind: "limit", start: true });
	assert.deepEqual(given, [held.github, held.own, held.team], "the claim hands each handler its card's list");
	await until("the cards taken", () => !storedNeeds().some((one) => ids.includes(one.id)) && !lastNeeds().some((one) => ids.includes(one.id)));
}
step("a flat assignment's repository stays on its stored card and its claim, and is left out of the list as sent");

// ---- The nine person-only kinds are absent to the attributed conversation, even without registration or preview

const teamsFeature = teams(host, engine);
await teamsFeature.start!();
const needsYou = (args: { action: "list" | "withdraw"; id?: string }) =>
	needsFeature.tools![0]!.execute(args as never, { conversationId: 1, callId: "agent-read" } as never, BACKGROUND_CONTEXT);
const personOnlyKinds = ["teamLead", "teamSettings", "teamPlanItem", "commandCheck", "toolCheck", "workWake", "lookOver", "teamRemoval", "teamRule"];
const ownList = await needsYou({ action: "list" });
const ownLine = ownList.output?.[0];
assert.ok(ownLine?.type === "text" && ownLine.text.includes("Kept?"));
for (const on of [false, true]) {
	await teamsFeature.handlers!["teams.setPreview"]!({ on });
	assert.equal((await teamsFeature.handlers!["teams.list"]!({}) as { preview: boolean }).preview, on);
	const { cards, marker } = await harness.commit(async (tx) => {
		// These rows simulate retained cards; no owner of one of the nine kinds is registered by this test.
		const doc = await needsIn(tx);
		const cards = personOnlyKinds.map((kind) => {
			const card = { id: `n${doc.next++}`, kind, projectId: "p1", conversationId: 1, callId: null, createdAt: 38 };
			doc.items[card.id] = card as never;
			return card;
		});
		const marker = await putNeed(tx, { kind: "question", projectId: "p1", conversationId: 3, callId: null, question: "Read back?" });
		return { cards, marker };
	});
	await until("the fixture commit read back", () => storedNeeds().some(({ id }) => id === marker.id));
	assert.deepEqual(storedNeeds().map(({ kind }) => kind), ["question", "question"]);
	assert.deepEqual(lastNeeds().map(({ kind }) => kind), ["question", "question"]);
	assert.deepEqual(await needsYou({ action: "list" }), ownList, `agent list with preview ${on}`);
	const refused = new Map();
	for (const { id, kind } of cards) {
		const result = await needsYou({ action: "withdraw", id });
		assert.equal(result.isError, true, `${kind} withdrawal refused with preview ${on}`);
		assert.ok(docs.get("pi2.needs").items[id], `${kind} stays waiting`);
		refused.set(id, result);
	}
	await harness.commit(async (tx) => {
		for (const { id } of [...cards, marker]) await withdrawNeed(tx, id);
	});
	for (const { id, kind } of cards) {
		assert.deepEqual(await needsYou({ action: "withdraw", id }), refused.get(id), `${kind} treated exactly as absent with preview ${on}`);
	}
}
step("all nine person-only kinds are treated as absent by the agent's list and withdraw, preview off and on");

// ---- Byte-for-byte legacy projection, before and after a test-only kind is stored

const [kept] = storedNeeds();
assert.ok(kept?.kind === "question");
type CardPayload<T> = T extends StoredNeed ? Omit<T, "id" | "projectId" | "conversationId" | "createdAt" | "callId"> : never;
const payloads = [
	{ kind: "decision", question: "Go?", choices: [{ id: "c1", label: "Yes" }, { id: "c2", label: "No" }], words: false },
	{ kind: "reach", change: { summary: "Let Forge run commands without asking", target: { kind: "agent", id: "forge" }, fields: [], op: {} }, why: null },
	{ kind: "rule", text: "Run tests.", binds: "everyone", why: null },
	{ kind: "limit", start, limit: { id: "r1", limit: "dailySpend", reason: "Over", provider: null, window: null, used: 21, max: 20, resetsAt: null } },
] satisfies CardPayload<StoredNeed>[];
const baseOf = (id: string, createdAt: number, blocking = false) => ({
	id, projectId: "p1", conversationId: 1, rootConversationId: 1, title: "Plan", rootTitle: "Plan",
	agentId: "orchestrator-p1", agentName: "Orchestrator", blocking, createdAt,
});
const legacyStored = await harness.commit(async (tx) => {
	const rows = [];
	for (const [index, payload] of payloads.entries()) {
		const createdAt = kept.createdAt + index + 1;
		rows.push(await putNeed(tx, { ...payload, projectId: "p1", conversationId: 1, callId: null, createdAt }));
	}
	return rows;
});
const approvalAt = kept.createdAt + 5;
const legacyApproval = asked({ id: "35", createdAt: approvalAt, projectSwitch: "merge" });
await until("all six built-in kinds sent", () => lastNeeds().length === 6);
const legacyItems = [
	{ ...baseOf(kept.id, kept.createdAt), kind: "question", question: "Kept?" },
	...legacyStored.map(({ id, createdAt }, index) => ({ ...baseOf(id, createdAt), ...payloads[index] })),
	{ ...baseOf("35", approvalAt, true), kind: "approval", tool: "bash", arguments: { command: "make" }, question: null, projectSwitch: "merge", answers: ["once", "deny"] },
];
const legacyJSON = JSON.stringify(legacyItems);
const legacyEventJSON = JSON.stringify({ event: "needs", items: legacyItems });
const assertLegacy = () => {
	assert.equal(JSON.stringify(needItems()), legacyJSON);
	assert.equal(JSON.stringify(needsFeature.greeting!()[0]), legacyEventJSON);
	assert.equal(JSON.stringify(broadcasts.filter((message) => message.event === "needs").at(-1)), legacyEventJSON);
};
assertLegacy();
assert.deepEqual(registeredNeedItems(), []);
const legacyEventCount = broadcasts.filter((message) => message.event === "needs").length;
step("with nothing registered, the six kinds' list and event match the main JSON");

const TEST_KIND = "testCard";
const REFUSED_LABEL = "Refused by its projection";
declare module "../src/needs.ts" {
	interface NeedKindTypes {
		testCard: { data: { label: string; internal: string }; answer: { allow: boolean }; item: { label: string } };
	}
}
const definition: NeedKindDefinition<typeof TEST_KIND> = {
	named: "a test card",
	check: (answer: Readonly<Record<string, unknown>>): answer is { kind: typeof TEST_KIND; allow: boolean } => {
		if (typeof answer.allow === "string") throw new Error(answer.allow); // Even a mistaken validator cannot echo input.
		return answer.kind === TEST_KIND && typeof answer.allow === "boolean" && Object.keys(answer).length === 2;
	},
	item: ({ label }, frame) => {
		if (label === REFUSED_LABEL) throw new Error("PROJECTOR WORDS"); // A kind refusing what is stored of its card.
		const fakeFrame = {
			id: "payload-id", conversation: 701, conversationId: 702, rootConversationId: 703, projectId: "payload-project",
			blocking: true, createdAt: 704, kind: "approval", title: "Payload title", rootTitle: "Payload root title",
			askedIn: { team: "payload-team", line: "Payload line", watcher: true },
		};
		Object.assign(frame, fakeFrame, { id: "mutated-id", agentId: "mutated-agent", agentName: "Mutated agent" });
		return {
			label, ...fakeFrame,
			agentId: label === "Still waiting" ? null : "projected-agent",
			agentName: label === "Still waiting" ? "Projected name" : 7 as unknown as string,
		};
	},
};
for (const kind of ["approval", "question", "decision", "reach", "rule", "limit"]) {
	assert.throws(() => defineNeedKind(kind as never, definition), { message: `Need kind already defined: ${kind}` });
}
const answer = { kind: TEST_KIND, allow: true } as const;
const data = { label: "Public card", internal: "Only the owner reads this" };
const given = { kind: TEST_KIND, projectId: "p1", conversationId: 1, callId: "internal-call", createdAt: 40, data } as const;
assert.throws(() => checkAnswer(answer), { message: `Unknown kind of answer: ${TEST_KIND}` });
await assert.rejects(harness.commit((tx) => putNeed(tx, given)), { message: "This need kind is not registered" });
assert.equal(docs.get("pi2.needs").registeredItems, undefined);
defineNeedKind(TEST_KIND, definition);
const replacement: NeedKindDefinition<typeof TEST_KIND> = {
	named: "a replacement card",
	check: (input): input is typeof answer => input.allow === "replacement",
	item: () => ({ label: "Replacement label" }),
};
assert.throws(() => defineNeedKind(TEST_KIND, replacement), { message: `Need kind already defined: ${TEST_KIND}` });
assert.doesNotThrow(() => checkAnswer(answer), "the first check still accepts");
assert.throws(() => checkAnswer({ kind: TEST_KIND, allow: "replacement" }), { message: "The answer to a test card is not in the right form." });
step("registration rejects built-in kinds and duplicates; a rejected replacement changes neither the name nor the check");

// Fixtures stand in for the nine person-only kinds' owners, which are not wired here: each defined once, by the first
// test to need it, with the test card's projection and an answer of its own kind.
const personOnlyDefined = new Set<string>();
/** Each call of a person-only fixture's projection, by kind, so that a test can tell it was never asked. */
const projectorCalls: string[] = [];
function definePersonOnlyKind(kind: string): string {
	const named = `a ${kind} fixture`;
	if (personOnlyDefined.has(kind)) return named;
	defineNeedKind(kind as typeof TEST_KIND, { ...definition, named,
		check: (input): input is typeof answer => input.kind === kind && typeof input.allow === "boolean" && Object.keys(input).length === 2,
		item: (given, frame) => {
			projectorCalls.push(kind);
			return definition.item(given, frame);
		} });
	personOnlyDefined.add(kind);
	return named;
}

const card = await harness.commit(async (tx) => Object.assign(await putNeed(tx, given), { provenance: "engine-only" }));
assert.deepEqual(await harness.commit((tx) => putNeed(tx, given)), card, "registered puts also replay by call id");
const findCard = (items: readonly { id: string }[]) => items.find(({ id }) => id === card.id);
await until("the registered card read back", () => registeredNeedItems().length === 1);
assert.deepEqual(docs.get("pi2.needs").registeredItems[card.id], { ...given, id: card.id, provenance: "engine-only" });
assert.equal(docs.get("pi2.needs").items[card.id], undefined);
const publicCard = { ...baseOf(card.id, 40), kind: TEST_KIND, label: data.label };
assert.deepEqual(registeredNeedItems(), [{ ...publicCard, agentId: "projected-agent" }], "the first item builder cannot replace or mutate the frame; only string attribution overrides count");
assert.equal(findCard(storedNeeds()), undefined);
assertLegacy();
assert.equal(broadcasts.filter((message) => message.event === "needs").length, legacyEventCount);
assert.equal(JSON.stringify(await handlers["needs.list"]!({})), JSON.stringify({ items: legacyItems }));
const agentList = (await needsYou({ action: "list" })).output?.[0];
assert.ok(agentList?.type === "text" && !agentList.text.includes(card.id));
assert.equal((await needsYou({ action: "withdraw", id: card.id })).isError, true);
await assert.rejects(claim(card.id, { kind: "question", text: "Do not echo" }), { message: "This is a test card, not a question" });
await assert.rejects(claim(card.id, answer), { message: "pi² cannot act on an answer to a test card yet" });
step("a registered card appears only in its human projection; the six-kind list and event are unchanged");

// #1383, P5g-1a: the one list for the person at cutover, unwired. Built-ins exactly as framed; a registered card only by
// its kind's own declaration, with the engine's frame and its declared fields alone; what is out is never counted.
{
	// The framed read takes conversations and agents from its commit, as a real engine keeps them; the stand-in engine's
	// are in memory, so its commits are given the same for this block, and what was stored is put back after it.
	const records = [[Library, { conversations }], [Agents, { agents }]] as const;
	const storedRecords = records.map(([token]) => [token.definition.kind, docs.has(token.definition.kind), docs.get(token.definition.kind)] as const);
	for (const [token, value] of records) docs.set(token.definition.kind, { ...structuredClone(token.definition.initial()), ...structuredClone(value) });
	const byAge = (a: { createdAt: number; id: string }, b: { createdAt: number; id: string }) => a.createdAt - b.createdAt || a.id.localeCompare(b.id, "en", { numeric: true });
	const declared = [{ kind: TEST_KIND, fields: ["label"] }];
	const admittedCard = { ...publicCard, agentId: "projected-agent" };
	const withCard = JSON.stringify([...legacyItems, admittedCard].sort(byAge));
	const shown = async (admissions: unknown, projectId?: unknown) => JSON.stringify(await humanNeedItems(admissions as never, projectId as never));

	for (const admissions of [[], undefined, null, TEST_KIND, { kind: TEST_KIND, fields: ["label"] }, [null, 7, TEST_KIND]]) {
		assert.equal(await shown(admissions), legacyJSON, `nothing admitted by ${JSON.stringify(admissions)}`);
	}
	assert.equal(await shown(declared), withCard);
	assert.deepEqual(Object.keys((await humanNeedItems(declared)).find(({ id }) => id === card.id)!),
		["id", "projectId", "conversationId", "rootConversationId", "title", "rootTitle", "agentId", "agentName", "blocking", "createdAt", "kind", "label"]);
	assert.equal(await shown([{ kind: TEST_KIND, fields: ["label", "internal"] }]), withCard, "a declared field the kind's projection leaves out is not taken from its data");
	assert.equal(await shown([{ kind: "question", fields: ["label"] }, ...declared]), withCard, "a built-in's declaration changes nothing");
	step("one list for the person: built-ins as framed, a registered card only by its declaration, frame and declared fields alone");

	for (const admissions of [
		[{ kind: "neverRegistered", fields: ["label"] }],
		[...declared, { kind: TEST_KIND, fields: ["label"] }],
		[{ kind: TEST_KIND, fields: [] }], [{ kind: TEST_KIND, fields: "label" }], [{ kind: TEST_KIND }],
		[{ kind: TEST_KIND, fields: ["label", "label"] }], [{ kind: TEST_KIND, fields: [""] }], [{ kind: TEST_KIND, fields: [7] }],
		[{ kind: TEST_KIND, fields: [" "] }], [{ kind: TEST_KIND, fields: ["label", "\t\n"] }], [{ kind: TEST_KIND, fields: ["label", "\u00a0"] }],
		[{ kind: TEST_KIND, fields: ["label"], item: () => ({}) }],
		[{ kind: TEST_KIND, fields: ["label"], revisionIn: () => 1 }],
		...["askedIn", "agentId", "title", "id", "kind", "data", "callId", "origins", "card", "asked", "forPerson", "submissionId", "conversation", "revision", "partHidden"]
			.map((field) => [{ kind: TEST_KIND, fields: ["label", field] }]),
	]) {
		assert.equal(await shown(admissions), legacyJSON, `excluded: ${JSON.stringify(admissions)}`);
	}
	const unreadable = [{ get kind(): string { throw new Error("DECLARATION WORDS"); }, fields: ["label"] }];
	assert.equal(await shown(unreadable), legacyJSON, "a declaration that cannot be read admits nothing and says nothing");
	step("an unregistered, repeated, inexact, blank or reserved declaration admits nothing of its kind");

	// #1383, P5g-1b: a revision reader is for the nine person-only kinds alone; any other kind is as it was, and is not asked.
	let asked = 0;
	const reader = { kind: TEST_KIND, revisionIn: () => { asked += 1; return 3; } };
	assert.equal(JSON.stringify(await humanNeedItems(declared, undefined, [reader])), withCard, "no revision on a kind outside the nine");
	assert.equal(JSON.stringify(await humanNeedItems([], undefined, [reader])), legacyJSON, "a revision reader admits nothing");
	assert.equal(asked, 0);
	step("a revision reader changes nothing of a kind outside the person-only nine");

	const inP1 = JSON.stringify([...legacyItems, admittedCard].filter((row) => row.projectId === "p1").sort(byAge));
	assert.equal(await shown(declared, "p1"), inP1);
	assert.equal(await shown(declared, "p2"), "[]");
	for (const projectId of [7, null, { id: "p1" }]) assert.equal(await shown(declared, projectId), "[]", `scope ${JSON.stringify(projectId)}`);
	const first = await humanNeedItems(declared);
	for (const row of first) Object.assign(row, { title: "CHANGED", label: "CHANGED" });
	assert.equal(await shown(declared), withCard, "rows given out are copies");
	assert.deepEqual(registeredNeedItems(), [admittedCard], "the registered bucket is as before");
	step("one project's list is filtered from the same read; anything but a project's id gives nothing");

	// Damage only a broken document could hold: an id that names two records, or a record under another key, is shown
	// in no row, while the six-kind list is as it is today.
	const damage = async (change: (doc: NeedsDoc) => void, read: () => boolean) => {
		await harness.commit(async (tx) => change(await needsIn(tx)));
		await until("damage read back", read);
	};
	const stored = () => docs.get("pi2.needs") as NeedsDoc;
	const record = structuredClone(stored().registeredItems![card.id]!);
	await damage((doc) => { doc.registeredItems!.n9001 = structuredClone(record); }, () => registeredNeedItems().length === 2);
	assert.equal(await shown(declared), legacyJSON, "an alias under another key");
	await damage((doc) => { delete doc.registeredItems!.n9001; doc.registeredItems!.n9002 = { ...structuredClone(record), id: "n9003" }; },
		() => registeredNeedItems().some(({ id }) => id === "n9003"));
	assert.equal(await shown(declared), withCard, "a record under a key that is not its id");
	const collides = { kind: "question" as const, id: card.id, projectId: "p1", conversationId: 1, callId: null, createdAt: 41, question: "Collides?" };
	await damage((doc) => { delete doc.registeredItems!.n9002; doc.items[card.id] = collides; }, () => needItems().some(({ id }) => id === card.id));
	assert.equal(needItems().length, legacyItems.length + 1, "today's list is unchanged by the composition");
	assert.equal(await shown(declared), legacyJSON, "a built-in and a registered card under one id");
	await damage((doc) => { delete doc.items[card.id]; }, () => !needItems().some(({ id }) => id === card.id));
	assert.equal(await shown(declared), withCard);
	assertLegacy();
	step("an ambiguous or misfiled id is in no row of the person's list");
	for (const [kind, had, value] of storedRecords) {
		if (had) docs.set(kind, value);
		else docs.delete(kind);
	}
}

let keepRegistered = true;
let registeredAnswers = 0;
onAnswer(TEST_KIND, async (tx, taken, checked) => {
	assert.deepEqual(checked, answer);
	assert.equal((await needsIn(tx)).registeredItems?.[taken.id], undefined, "the handler runs in the claim commit");
	registeredAnswers++;
	if (!keepRegistered) return undefined;
	assert.deepEqual(taken.data, data);
	taken.data.label = "Still waiting";
	return { keep: true };
});
const badForm = { message: "The answer to a test card is not in the right form." };
const beforeMalformed = commits;
await assert.rejects(claim(card.id, { kind: TEST_KIND, allow: "secret answer" } as never), badForm);
await assert.rejects(handlers["needs.answer"]!({ id: card.id, answer: { kind: TEST_KIND, text: "another secret answer" } }), badForm);
assert.equal(commits, beforeMalformed);
assert.ok(findCard(registeredNeedItems()));
assert.deepEqual(await handlers["needs.answer"]!({ id: card.id, answer }), {});
assert.deepEqual(registeredNeedItems(), [{ ...publicCard, label: "Still waiting", agentName: "Projected name" }]);
keepRegistered = false;
const racing = await Promise.allSettled([claim(card.id, answer), claim(card.id, answer)]);
assert.deepEqual(racing.map((result) => result.status), ["fulfilled", "rejected"]);
assert.equal((racing[1] as PromiseRejectedResult).reason.message, GONE);
assert.equal(registeredAnswers, 2, "one call to keep, one winning claim");
assert.deepEqual(registeredNeedItems(), []);
assertLegacy();
await claim("35", { kind: "approval", decision: "deny" });
assert.equal(await legacyApproval, "deny");
step("claim validates registered answers without echo, keeps by handler outcome, and takes a racing answer once");

const forArchive = await harness.commit((tx) => putNeed(tx, { ...given, conversationId: 3, callId: null }));
await until("registered card before its conversation is archived", () => registeredNeedItems().some(({ id }) => id === forArchive.id));
conversations["3"]!.archivedAt = 50;
needsFeature.putAwayChanged!();
await harness.commit(async () => {}); // The archive hook queues its commit synchronously, before this one.
assert.equal(docs.get("pi2.needs").registeredItems[forArchive.id], undefined);
assert.deepEqual(registeredNeedItems(), []);
step("the built-in archive cleanup also withdraws a registered card");

const sharedCall = { projectId: "p1", conversationId: 1, callId: "shared-call" } as const;
const builtin = { ...sharedCall, kind: "question", question: "Built-in first" } as const;
const registered = { ...given, ...sharedCall };
const builtinFirst = await harness.commit((tx) => putNeed(tx, builtin));
const registeredFirst = await harness.commit((tx) => putNeed(tx, registered));
assert.notEqual(builtinFirst.id, registeredFirst.id);
assert.deepEqual(await harness.commit((tx) => putNeed(tx, { ...builtin, question: "Built-in replay" })), builtinFirst);
assert.deepEqual(await harness.commit((tx) => putNeed(tx, { ...registered, data: { ...data, label: "Registered replay" } })), registeredFirst);
step("a built-in and registered card sharing one call id each replay to their own first card");

// ---- Preparation before a stored claim, and settlement with its outcome

const putCard = async () => {
	const row = await harness.commit((tx) => putNeed(tx, { ...given, callId: null }));
	await until("prepared card read back", () => registeredNeedItems().some(({ id }) => id === row.id));
	return row;
};
const savedCard = (id: string) => docs.get("pi2.needs").registeredItems[id];
const shownLabel = (id: string) => {
	const row = registeredNeedItems().find((item) => item.id === id);
	return row?.kind === TEST_KIND ? row.label : undefined;
};
function gate() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

await test("prepare a stored answer outside the claim commit", async (t) => {
	await t.test("pass a copy, the answer and device; settle after storage, before reload and after-work", async () => {
		const row = await putCard();
		const value = { prepared: "not stored" };
		const thrown = new Error("success cleanup failed");
		const initial = opened;
		const trace: string[] = claimTrace = [];
		onPrepare(TEST_KIND, async (seen, checked, device) => {
			assert.equal(opened, initial);
			assert.deepEqual(seen, row);
			assert.deepEqual(checked, answer);
			assert.equal(device, "test-device");
			seen.data.label = "only the preparer sees this";
			assert.deepEqual(savedCard(row.id), row);
			assert.equal(shownLabel(row.id), data.label);
			trace.push("prepare");
			await harness.commit(async () => { trace.push("prepare's own commit"); });
			return { value, async settle(committed) {
				assert.equal(savedCard(row.id), undefined);
				trace.push(`settle:${committed}`);
				throw thrown;
			} };
		});
		onAnswer(TEST_KIND, async (_tx, taken, checked, prepared) => {
			assert.deepEqual(taken, row);
			assert.deepEqual(checked, answer);
			assert.equal(prepared, value);
			trace.push("handler");
			return { after: async () => void trace.push("after") };
		});
		try {
			assert.deepEqual(await claim(row.id, answer, "test-device"), {});
			assert.deepEqual(trace, ["prepare", "prepare's own commit", "stored", "handler", "stored", "settle:true", "reload", "after"]);
			assert.equal(logged.at(-1)?.[1], thrown);
		} finally { claimTrace = undefined; }
	});

	await t.test("a preparer rejection never opens a claim commit", async () => {
		const row = await putCard();
		const initial = opened;
		const refusal = new Error("could not prepare");
		let calls = 0;
		onPrepare(TEST_KIND, async (seen) => { calls++; seen.data.label = "changed a copy"; throw refusal; });
		await assert.rejects(claim(row.id, answer), (error) => error === refusal);
		assert.equal(calls, 1, "a second registration replaced the first");
		assert.equal(opened, initial);
		assert.deepEqual(savedCard(row.id), row);
		assert.equal(shownLabel(row.id), data.label);
	});

	for (const road of ["withdrawn", "checkStored", "handler", "store"] as const) await t.test(`settle a failed claim once: ${road}`, async () => {
		const row = await putCard();
		const failure = new Error(`${road} failed`);
		const cleanup = new Error("rollback cleanup failed");
		const settlements: boolean[] = [];
		const refused = road === "withdrawn" ? { message: GONE } : road === "checkStored"
			? { message: "This is a test card, not a question" } : (error: unknown) => error === failure;
		onPrepare(TEST_KIND, async () => {
			if (road === "withdrawn") await harness.commit((tx) => withdrawNeed(tx, row.id));
			return { value: null, async settle(committed) { settlements.push(committed); throw cleanup; } };
		});
		let handling = 0;
		onAnswer(TEST_KIND, async () => {
			handling++;
			if (road === "handler") throw failure;
			if (road === "store") storeFailure = failure;
			return { after: async () => assert.fail("a rolled-back claim did not commit") };
		});
		await assert.rejects(claim(row.id, road === "checkStored" ? { kind: "question", text: "wrong kind" } : answer), refused);
		assert.deepEqual(settlements, [false]);
		assert.equal(logged.at(-1)?.[1], cleanup);
		assert.equal(handling, Number(road === "handler" || road === "store"));
		assert.deepEqual(savedCard(row.id), road === "withdrawn" ? undefined : row);
	});

	await t.test("another claim of the same id waits through preparation and settlement, not another id", async () => {
		const row = await putCard(), other = await putCard();
		const ready = gate(), launch = gate();
		const stored = gate(), release = gate();
		const seen: string[] = [];
		onPrepare(TEST_KIND, async ({ id }) => {
			seen.push(id);
			if (id !== row.id) return undefined;
			ready.resolve();
			await launch.promise;
			return { value: id, async settle(committed) { assert.ok(committed); stored.resolve(); await release.promise; } };
		});
		onAnswer(TEST_KIND, async () => undefined);
		const first = claim(row.id, answer);
		await ready.promise;
		let replies = 0;
		const refused = () => assert.rejects(claim(row.id, answer).catch((error) => { replies++; throw error; }), { message: GONE });
		const second = refused();
		await claim(other.id, answer);
		assert.deepEqual(seen, [row.id, other.id]);
		launch.resolve();
		await stored.promise;
		assert.equal(savedCard(row.id), undefined);
		const third = refused(); // The cache may already know it is gone; it still waits for cleanup.
		await Promise.resolve();
		await Promise.resolve();
		assert.equal(replies, 0);
		release.resolve();
		await Promise.all([first, second, third]);
		assert.equal(replies, 2);
		assert.deepEqual(seen, [row.id, other.id]);
	});

	await t.test("no registered preparer adds no tick and preserves the claim order", async () => {
		const initial = opened;
		const trace: string[] = claimTrace = [];
		onAnswer("rule", async (_tx, _card, _answer, prepared) => {
			assert.equal(prepared, undefined);
			trace.push("handler");
			return { after: async () => void trace.push("after") };
		});
		const row = await put({ kind: "rule", projectId: "p1", conversationId: 1, callId: null, text: "Kept", binds: "everyone", why: null });
		trace.length = 0;
		try {
			const taken = claim(row.id, { kind: "rule", accept: false });
			assert.equal(opened, initial + 2, "the original claim opens its commit before yielding");
			assert.deepEqual(await taken, {});
			assert.deepEqual(trace, ["handler", "stored", "reload", "after"]);
		} finally { claimTrace = undefined; }
	});
});

await test("prepare only Start Anyway on an assignment, bound to the whole card", async (t) => {
	installLimitAnswers(host, engine);
	type LimitCard = Extract<StoredNeed, { kind: "limit" }>;
	assert.ok(limit.kind === "limit");
	const later = { ...limit.limit, id: "r2" };
	const readingChanged = { message: "The limit reading changed. Look at it again before allowing this start." };
	const allow = { kind: "limit", start: true } as const;
	const putLimit = async (kind: Start["kind"] = "assign") => await put({
		kind: "limit", projectId: "p1", conversationId: 1, callId: null,
		start: { ...start, kind, work: kind === "assign" ? 1 : null, chat: kind === "continue" ? 3 : null }, limit: limit.limit,
	}) as LimitCard;
	const savedLimit = (id: string): LimitCard | undefined => docs.get("pi2.needs").items[id];
	const changeLimit = (id: string, edit: (card: LimitCard) => void) => harness.commit(async (tx) => {
		edit((await needsIn(tx)).items[id] as LimitCard);
	});

	await t.test("without a preparer the existing assignment commits immediately", async () => {
		const row = await putLimit();
		onLimitAssignment(async (_tx, card, value) => {
			assert.deepEqual(card, row);
			assert.equal(value, undefined);
			return { child: 3 };
		});
		const initial = opened;
		const taken = claim(row.id, allow);
		assert.equal(opened, initial + 1);
		assert.deepEqual(await taken, {});
		assert.equal(savedLimit(row.id), undefined);
	});

	await t.test("a flat assignment opens its commit immediately even with a preparer installed", async () => {
		const row = await putLimit();
		let skipped = false;
		onLimitAssignment(async (_tx, card, value) => {
			assert.deepEqual(card, row);
			assert.equal(value, undefined);
			return { child: 3 };
		}, (card) => {
			assert.equal(card.start.list, undefined);
			skipped = true;
			return undefined;
		});
		const initial = opened;
		const taken = claim(row.id, allow);
		assert.equal(skipped, true);
		assert.equal(opened, initial + 1);
		assert.deepEqual(await taken, {});
		assert.equal(savedLimit(row.id), undefined);
	});

	await t.test("Leave and non-assignment starts do not call the assignment preparer", async () => {
		onLimitAssignment(async () => assert.fail("not an assignment answer"), async () => assert.fail("not a start to prepare"));
		const leave = await putLimit();
		assert.deepEqual(await claim(leave.id, { ...allow, start: false }), {});
		assert.equal(savedLimit(leave.id), undefined);
		for (const kind of ["new", "continue"] as const) {
			const row = await putLimit(kind);
			await assert.rejects(claim(row.id, allow), { message: "The parent conversation was put away." });
			assert.deepEqual(savedLimit(row.id), row);
		}
	});

	await t.test("a kept card settles true and a queued answer cannot accept its new reading", async () => {
		const row = await putLimit();
		const prepare = gate();
		const value = { ready: true };
		const settled: boolean[] = [];
		let starts = 0, preparations = 0;
		onLimitAssignment(async (_tx, card, prepared) => {
			starts++;
			assert.deepEqual(card, row);
			assert.equal(prepared, value);
			return { limit: later };
		}, async (card, device) => {
			preparations++;
			assert.deepEqual(card, row);
			assert.equal(device, "test-device");
			card.start.task = "edited only the copy";
			await prepare.promise;
			return { value, async settle(committed) {
				assert.deepEqual(savedLimit(row.id), { ...row, limit: later, confirmed: [row.limit] });
				settled.push(committed);
			} };
		});
		const first = claim(row.id, allow, "test-device");
		const raced = assert.rejects(claim(row.id, allow), readingChanged);
		prepare.resolve();
		assert.deepEqual(await first, { held: true, limit: later });
		await raced;
		assert.deepEqual([starts, preparations, ...settled], [1, 1, true]);
	});

	for (const [field, edit] of [
		["reading id", (card) => { card.limit.id = later.id; }],
		["same reading id, different limit", (card) => { card.limit.used++; }],
		["start", (card) => { card.start.task = "edited in the store"; }],
		["confirmed", (card) => { card.confirmed = [later]; }],
	] satisfies [string, (card: LimitCard) => void][]) await t.test(`refuse and settle false if ${field} changes during preparation`, async () => {
		const row = await putLimit();
		const settled: boolean[] = [];
		onLimitAssignment(async () => assert.fail("the changed card must not start"), async () => {
			await changeLimit(row.id, edit);
			return { value: undefined, async settle(committed) { settled.push(committed); } };
		});
		await assert.rejects(claim(row.id, allow), readingChanged);
		const changed = structuredClone(row);
		edit(changed);
		assert.deepEqual(savedLimit(row.id), changed);
		assert.deepEqual(settled, [false]);
	});
});

// ---- A paired device's proof for a stored card (part 5b): no caller passes one yet

await test("prove a device's standing, then its sight of the card as committed, before telling it anything", async (t) => {
	type LimitCard = Extract<StoredNeed, { kind: "limit" }>;
	type Verdict = "yes" | "no" | "throws" | "truthy";
	assert.ok(limit.kind === "limit");
	const readingChanged = { message: "The limit reading changed. Look at it again before allowing this start." };
	const stored = (id: string) => docs.get("pi2.needs").items[id] ?? docs.get("pi2.needs").registeredItems?.[id];
	const putBuiltIn = async (given: any) => {
		const row = await put(given);
		await until("the card read back", () => storedNeeds().some(({ id }) => id === row.id));
		return row;
	};
	const putLimit = () => putBuiltIn({ kind: "limit", projectId: "p1", conversationId: 1, callId: null, start: { ...start, kind: "assign", work: 1 }, limit: limit.limit }) as Promise<LimitCard>;
	const changeCard = (id: string, edit: (card: any) => void) => harness.commit(async (tx) => {
		const doc = await needsIn(tx);
		edit(doc.items[id] ?? doc.registeredItems![id]);
	});
	/** A proof the test answers call by call, recording each check, the card it was shown, and that both ran in one commit. */
	function proving(trace: string[], standing: (call: number) => Verdict = () => "yes", sight: (call: number, card: any) => Verdict = () => "yes") {
		let standings = 0, sights = 0, at: Tx | undefined;
		const seen: unknown[] = [];
		const proof: NeedDeviceProof = {
			device: "proved-device",
			async standingIn(tx) {
				at = tx;
				trace.push("standing");
				const verdict = standing(++standings);
				if (verdict === "throws") throw new Error("the socket closed");
				return verdict === "yes" ? undefined : "Open pi² with Face ID again.";
			},
			async seesIn(tx, card) {
				assert.equal(tx, at, "sight is asked in the standing's own commit");
				trace.push("sees");
				seen.push(structuredClone(card));
				(card as { projectId: string }).projectId = "changed only the copy";
				const verdict = sight(++sights, card);
				if (verdict === "throws") throw new Error("unresolved");
				return verdict === "truthy" ? "yes" as unknown as boolean : verdict === "yes";
			},
		};
		return { proof, seen, calls: () => [standings, sights] };
	}

	await t.test("allowed: proved before preparing and again in the taking commit, on copies", async () => {
		const row = await putCard();
		const trace: string[] = [];
		const { proof, seen } = proving(trace);
		const value = { prepared: true };
		onPrepare(TEST_KIND, async (card, _answer, device) => {
			assert.deepEqual(card, row);
			assert.equal(device, "proved-device");
			trace.push("prepare");
			return { value, async settle(committed) { trace.push(`settle:${committed}`); } };
		});
		onAnswer(TEST_KIND, async (_tx, taken, _answer, prepared) => {
			assert.deepEqual(taken, row, "the proof changed its copy, not the card");
			assert.equal(prepared, value);
			trace.push("handler");
			return undefined;
		});
		assert.deepEqual(await claim(row.id, answer, proof), {});
		assert.deepEqual(trace, ["standing", "sees", "prepare", "standing", "sees", "handler", "settle:true"]);
		assert.deepEqual(seen, [row, row]);
		assert.equal(stored(row.id), undefined);
	});

	for (const [what, standing, sight, checks] of [
		["the standing is refused", () => "no", undefined, ["standing"]],
		["the standing check throws", () => "throws", undefined, ["standing"]],
		["the card is hidden", undefined, () => "no", ["standing", "sees"]],
		["the sight check throws", undefined, () => "throws", ["standing", "sees"]],
		["the sight check answers other than true", undefined, () => "truthy", ["standing", "sees"]],
		["the card is withdrawn, still cached", undefined, undefined, ["standing"]],
	] as [string, (() => Verdict) | undefined, (() => Verdict) | undefined, string[]][]) await t.test(`before preparing, ${what}: GONE, nothing prepared or handled`, async () => {
		const row = await putCard();
		const trace: string[] = [];
		onPrepare(TEST_KIND, async () => assert.fail("nothing is prepared without proof"));
		onAnswer(TEST_KIND, async () => assert.fail("no handler without proof"));
		const withdrawn = checks.length === 1 && standing === undefined ? harness.commit((tx) => withdrawNeed(tx, row.id)) : undefined;
		await assert.rejects(claim(row.id, answer, proving(trace, standing, sight).proof), { message: GONE });
		await withdrawn;
		assert.deepEqual(trace, checks);
		assert.deepEqual(stored(row.id), withdrawn === undefined ? row : undefined);
	});

	await t.test("a changed reading is told only once the card is proved", async () => {
		onLimitAssignment(async () => assert.fail("not started"), async () => assert.fail("not prepared"));
		for (const sight of ["no", "yes"] as const) {
			const row = await putLimit();
			const changed = changeCard(row.id, (card) => { card.limit.id = "r2"; }); // Committed before the claim's proof, not yet cached.
			await assert.rejects(claim(row.id, { kind: "limit", start: true }, proving([], undefined, () => sight).proof), sight === "no" ? { message: GONE } : readingChanged);
			await changed;
			assert.equal(stored(row.id).limit.id, "r2");
		}
	});

	for (const [what, standing, sight, checks] of [
		["the standing is lost", (n) => n === 1 ? "yes" : "no", undefined, ["standing"]],
		["the standing check throws", (n) => n === 1 ? "yes" : "throws", undefined, ["standing"]],
		["the card is hidden", undefined, (n) => n === 1 ? "yes" : "no", ["standing", "sees"]],
		["the committed card moved out of sight", undefined, (_n, card) => card.data.label === "moved" ? "no" : "yes", ["standing", "sees"]],
	] as [string, ((n: number) => Verdict) | undefined, ((n: number, card: any) => Verdict) | undefined, string[]][]) await t.test(`at the taking commit, ${what}: GONE, no handler, settled false`, async () => {
		const row = await putCard();
		const trace: string[] = [];
		const moves = what.includes("moved");
		onPrepare(TEST_KIND, async () => {
			if (moves) await changeCard(row.id, (card) => { card.data.label = "moved"; });
			trace.push("prepare");
			return { value: 1, async settle(committed) { trace.push(`settle:${committed}`); } };
		});
		onAnswer(TEST_KIND, async () => assert.fail("no handler without proof"));
		await assert.rejects(claim(row.id, answer, proving(trace, standing, sight).proof), { message: GONE });
		assert.deepEqual(trace, ["standing", "sees", "prepare", ...checks, "settle:false"]);
		assert.deepEqual(stored(row.id), moves ? { ...row, data: { ...row.data, label: "moved" } } : row);
	});

	await t.test("the committed card is prepared under proof, never a different cached one; unproved, the cache as before", async () => {
		const row = await putCard();
		const preparedFrom: string[] = [];
		onPrepare(TEST_KIND, async (card) => { preparedFrom.push(card.data.label); return undefined; });
		onAnswer(TEST_KIND, async () => { throw new Error("kept"); });
		const moved = changeCard(row.id, (card) => { card.data.label = "moved"; });
		await assert.rejects(claim(row.id, answer, proving([]).proof), { message: "kept" });
		await moved;
		await until("the move cached", () => shownLabel(row.id) === "moved");
		const again = changeCard(row.id, (card) => { card.data.label = "again"; });
		await assert.rejects(claim(row.id, answer), { message: "kept" });
		await again;
		assert.deepEqual(preparedFrom, ["moved", "moved"]);
	});

	await t.test("after waiting on another claim, the proof is asked again: lost, or the card drifted meanwhile", async () => {
		const row = await putCard();
		const ready = gate(), go = gate();
		const preparedFrom: string[] = [];
		onPrepare(TEST_KIND, async (card) => {
			preparedFrom.push(card.data.label);
			if (preparedFrom.length > 1) return undefined;
			ready.resolve();
			await go.promise;
			throw new Error("the first could not prepare");
		});
		onAnswer(TEST_KIND, async (_tx, taken) => { assert.equal(taken.data.label, "drifted"); return undefined; });
		const first = claim(row.id, answer);
		await ready.promise;
		let standing: Verdict = "yes";
		const lostTrace: string[] = [], keptTrace: string[] = [];
		const lost = assert.rejects(claim(row.id, answer, proving(lostTrace, () => standing).proof), { message: GONE });
		const kept = claim(row.id, answer, proving(keptTrace).proof);
		await changeCard(row.id, (card) => { card.data.label = "drifted"; });
		assert.deepEqual([lostTrace, keptTrace], [[], []], "both wait their turn before any proof");
		standing = "no";
		go.resolve();
		await assert.rejects(first, { message: "the first could not prepare" });
		await lost;
		assert.deepEqual(await kept, {});
		assert.deepEqual(preparedFrom, [data.label, "drifted"]);
		assert.deepEqual([lostTrace, keptTrace], [["standing"], ["standing", "sees", "standing", "sees"]]);
		assert.equal(stored(row.id), undefined);
	});

	await t.test("with no preparer the one taking commit proves before the answer's form is checked", async () => {
		const trace: string[] = [];
		onAnswer("rule", async () => { trace.push("handler"); return undefined; });
		const row = await putBuiltIn({ kind: "rule", projectId: "p1", conversationId: 1, callId: null, text: "Proved", binds: "everyone", why: null });
		const wrong = { kind: "question", text: "not told it is a rule" } as const;
		await assert.rejects(claim(row.id, wrong, proving(trace, undefined, () => "no").proof), { message: GONE });
		await assert.rejects(claim(row.id, wrong, proving(trace, () => "no").proof), { message: GONE });
		assert.deepEqual(trace, ["standing", "sees", "standing"]);
		await assert.rejects(claim(row.id, wrong, proving([]).proof), { message: "This is a proposed rule, not a question" });
		trace.length = 0;
		assert.deepEqual(await claim(row.id, { kind: "rule", accept: false }, proving(trace).proof), {});
		assert.deepEqual(trace, ["standing", "sees", "handler"]);
	});

	await t.test("Leave on a limit card is proved before preparing and at the taking commit", async () => {
		onLimitAssignment(async () => assert.fail("Leave starts nothing"), async () => assert.fail("Leave prepares nothing"));
		const leave = { kind: "limit", start: false } as const;
		for (const [standing, sight, checks] of [
			[() => "no", undefined, ["standing"]],
			[undefined, (n) => n === 1 ? "yes" : "no", ["standing", "sees", "standing", "sees"]],
			[(n) => n === 1 ? "yes" : "throws", undefined, ["standing", "sees", "standing"]],
		] as [((n: number) => Verdict) | undefined, ((n: number) => Verdict) | undefined, string[]][]) {
			const row = await putLimit();
			const trace: string[] = [];
			await assert.rejects(claim(row.id, leave, proving(trace, standing, sight).proof), { message: GONE });
			assert.deepEqual(trace, checks);
			assert.deepEqual(stored(row.id), row);
		}
		const row = await putLimit();
		const trace: string[] = [];
		assert.deepEqual(await claim(row.id, leave, proving(trace).proof), {});
		assert.deepEqual(trace, ["standing", "sees", "standing", "sees"]);
		assert.equal(stored(row.id), undefined);
	});

	await t.test("the Inbox's items are not the proof's: answered as before", async () => {
		const waiting = asked({ id: "60", kind: "question", tool: "ask_user", question: "Proved?", conversationId: 4 });
		await until("the question waits", () => inbox.get("60") !== undefined);
		const { proof, calls } = proving([], () => "no", () => "no");
		assert.deepEqual(await claim("60", { kind: "question", text: "yes" }, proof), {});
		assert.equal(await waiting, "yes");
		assert.deepEqual(calls(), [0, 0]);
	});
});

// ---- P5d1 (#1383): the device's own live proof reaches an assignment's preparation, and nothing else's. work.ts's
// `prepareTeamCard` (P5d2) uses it for a device's Start Anyway on a team's list; engine/test/teamwork.ts tests that.

await test("carry the exact device proof to an assignment's preparation only", async (t) => {
	type LimitCard = Extract<StoredNeed, { kind: "limit" }>;
	assert.ok(limit.kind === "limit");
	const allow = { kind: "limit", start: true } as const;
	const stored = (id: string): LimitCard | undefined => docs.get("pi2.needs").items[id];
	const putLimit = async (kind: Start["kind"] = "assign") => {
		const row = await put({ kind: "limit", projectId: "p1", conversationId: 1, callId: null,
			start: { ...start, kind, work: kind === "assign" ? 1 : null, chat: kind === "continue" ? 3 : null }, limit: limit.limit }) as LimitCard;
		await until("the limit card read back", () => storedNeeds().some(({ id }) => id === row.id));
		return row;
	};
	/** A live proof: its standing and sight are read at each ask, so a test can lose either while the start is prepared. */
	const live = (trace: string[]) => {
		const state = { stands: true, sees: true };
		const proof: NeedDeviceProof = {
			device: "proved-device",
			async standingIn() { trace.push("standing"); return state.stands ? undefined : "Open pi² with Face ID again."; },
			async seesIn() { trace.push("sees"); return state.sees; },
		};
		return { proof, state };
	};

	await t.test("the same live proof reaches the assignment's preparer, after it is proved, and the start uses what was prepared", async () => {
		const row = await putLimit();
		const trace: string[] = [];
		const { proof } = live(trace);
		const value = { prepared: "for this card" };
		const settled: boolean[] = [];
		onLimitAssignment(async (_tx, card, prepared) => {
			assert.deepEqual(card, row);
			assert.equal(prepared, value);
			trace.push("start");
			return { child: 3 };
		}, async (card, device, given) => {
			assert.deepEqual(card, row);
			assert.equal(device, "proved-device");
			assert.equal(given, proof, "the very proof claim checked, not a copy or one rebuilt from the id");
			trace.push("prepare");
			await harness.commit(async (tx) => assert.equal(await given!.standingIn(tx), undefined));
			return { value, async settle(committed) { settled.push(committed); } };
		});
		assert.deepEqual(await claim(row.id, allow, proof), {});
		assert.deepEqual(trace, ["standing", "sees", "prepare", "standing", "standing", "sees", "start"]);
		assert.deepEqual(settled, [true]);
		assert.equal(stored(row.id), undefined);
	});

	await t.test("a device's id alone, or no device, prepares with no proof", async () => {
		const seen: unknown[][] = [];
		onLimitAssignment(async () => ({ child: 3 }), async (_card, device, given) => {
			seen.push([device, given]);
			return { value: undefined, async settle() {} };
		});
		for (const from of ["proved-device", undefined]) {
			const row = await putLimit();
			assert.deepEqual(await claim(row.id, allow, from), {});
			assert.equal(stored(row.id), undefined);
		}
		assert.deepEqual(seen, [["proved-device", undefined], [undefined, undefined]]);
	});

	for (const lost of ["stands", "sees"] as const) await t.test(`the device's ${lost === "stands" ? "session" : "sight of the card"} lost while it is prepared: GONE, never started, settled false`, async () => {
		const row = await putLimit();
		const trace: string[] = [];
		const { proof, state } = live(trace);
		const settled: boolean[] = [];
		onLimitAssignment(async () => assert.fail("a start whose device lost its proof never starts"), async (_card, _device, given) => {
			assert.equal(given, proof);
			trace.push("prepare");
			state[lost] = false;
			return { value: "prepared", async settle(committed) { settled.push(committed); } };
		});
		await assert.rejects(claim(row.id, allow, proof), { message: GONE });
		assert.deepEqual(trace, ["standing", "sees", "prepare", "standing", ...(lost === "sees" ? ["sees"] : [])]);
		assert.deepEqual(settled, [false]);
		assert.deepEqual(stored(row.id), row);
	});

	await t.test("Leave, and starts that are not assignments, prepare no assignment under a proof", async () => {
		onLimitAssignment(async () => assert.fail("not an assignment's start"), async () => assert.fail("no assignment is prepared"));
		const trace: string[] = [];
		const { proof } = live(trace);
		const leave = await putLimit();
		assert.deepEqual(await claim(leave.id, { ...allow, start: false }, proof), {});
		assert.equal(stored(leave.id), undefined);
		for (const kind of ["new", "continue"] as const) {
			const row = await putLimit(kind);
			await assert.rejects(claim(row.id, allow, proof), { message: "The parent conversation was put away." });
			assert.deepEqual(stored(row.id), row);
		}
		assert.deepEqual(trace, Array.from({ length: 3 }, () => ["standing", "sees", "standing", "sees"]).flat());
	});
});

// Only the relay is substituted, but where the dormant real arrival is tried. Takes, rolls back, concurrent claims and
// reopened receipts use SQLite.
const LeadWakes = defineDoc({ kind: "test.leadWakes", version: 1, scope: "session", initial: () => ({ queued: [] as Parameters<ArriveLeadAnswerIn>[1][] }), checkpointWhen: () => true });
// Who is a watcher, once for this file: the team named here, if any.
let watcher: string | undefined;
wireWatcher((id) => id === watcher);
await test("unwired lead claims", async (t) => withWakeStore(async ({ commit, read, preview, restart }) => {
	const ctx = BACKGROUND_CONTEXT;
	const ids = await commit(projectIn);
	const { current: web, other: apiLead, root: top, earlier } = ids;
	const worker = await commit(async (tx) => {
		const { agents } = await tx.doc(Agents);
		agents.forge = { ...agents[lead]!, id: "forge", name: "Forge" };
		const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
		(await tx.doc(Library)).conversations[id] = meta("Untrusted title", { projectId, agentId: "forge", parent: web, subChatTask: 902 });
		await putTeam(tx, teamFixture(ids, { withoutAsking: { ...teamFixture(ids).withoutAsking, answerQuestions: true } }));
		await putTeam(tx, { ...otherTeamFixture(ids), above: team, withoutAsking: { ...otherTeamFixture(ids).withoutAsking, answerQuestions: true } });
		await putMember(tx, projectId, "forge", team);
		return id;
	});
	const changeTree = (fn: (tree: NonNullable<TeamsDoc["projects"][string]>) => void) =>
		commit(async (tx) => fn((await tx.doc(Teams)).projects[projectId]!));
	await changeTree(({ teams }) => Object.assign(teams[team]!, { confirmedName: "Web" }));
	await preview();
	const waitingInbox = new Inbox();
	let booted!: ReturnType<typeof needs>;
	const sent: unknown[] = [], logged: unknown[][] = [];
	// Each store's harness, watched: no read or commit while Needs' own observer advances, and how many reads of pi2.needs
	// are going (one may be made to fail).
	let inNeedsAdvance = 0, needsAdvances = 0, readingNeeds = 0, failNeedsRead = false;
	const duringAdvance: string[] = [];
	const guarded = new WeakSet<object>();
	const guard = () => {
		const harness = read() as unknown as Record<"snapshot" | "commit", (...args: any[]) => Promise<unknown>>;
		if (guarded.has(harness)) return;
		guarded.add(harness);
		const { snapshot, commit } = harness;
		harness.snapshot = (token: unknown, ...rest: unknown[]) => {
			if (inNeedsAdvance > 0) duringAdvance.push("snapshot");
			if (token !== Needs) return snapshot.call(harness, token, ...rest);
			readingNeeds++;
			const reading = failNeedsRead ? Promise.reject(new Error("read failed")) : snapshot.call(harness, token, ...rest);
			failNeedsRead = false;
			return reading.finally(() => { readingNeeds--; });
		};
		harness.commit = (...args: unknown[]) => {
			if (inNeedsAdvance > 0) duringAdvance.push("commit");
			return commit.apply(harness, args);
		};
	};
	const watchAdvance = <T>(start: () => Promise<T>) => {
		const harness = read(), observe = harness.observeCommits;
		harness.observeCommits = (observer: Parameters<typeof observe>[0]) => observe.call(harness, { ...observer, advance(...args: Parameters<typeof observer.advance>) {
			inNeedsAdvance++;
			needsAdvances++;
			try { observer.advance(...args); } finally { inNeedsAdvance--; }
		} });
		return start().finally(() => { harness.observeCommits = observe; });
	};
	// Needs takes leads' words past 7 days off by itself as it runs. The readers' fixtures below keep such words on purpose,
	// so it is stopped as each boot starts it, no words being due then, and tried live in a subtest of its own.
	const boot = async (live = false) => {
		const library = (await read().snapshot(Library, ctx))!;
		const agents = (await read().snapshot(Agents, ctx))!.agents;
		const host = { inbox: waitingInbox, conversations: () => library.conversations, features: [], working: () => false } as unknown as Host;
		const engine = { harness: read, context: () => ctx, library: () => library, agents: () => agents,
			broadcast(message: unknown) { sent.push(message); }, log(...words: unknown[]) { logged.push(words); } } as unknown as Engine;
		guard();
		await projects(host, engine).start!();
		booted = needs(host, engine);
		await watchAdvance(booted.start!);
		if (!live) await booted.stopping!();
	};
	await boot();
	const tool = teamsNeedsYouTool();
	let nextAsk = 0;
	const ask = async (conversationId = worker, more: object = {}, taskId = 71) => {
		const result = await tool.execute({ action: "ask", question: "Merge now?", ...more } as never, { conversationId, taskId, callId: `ask-${++nextAsk}` } as never, ctx);
		assert.equal(result.isError, undefined);
		return (result.details as { need: string }).need;
	};
	const run = (inputs?: number[], nested = false) => commit(async (tx) => {
		const live = await tx.doc(LiveDoc, worker as ConversationId);
		if (inputs === undefined) delete live.run;
		else live.run = { inputs } as never;
		live.tools = inputs !== undefined && !nested ? [{ taskId: 71 }] as never : [];
		live.nestedTools = inputs !== undefined && nested ? [{ taskId: 71 }] as never : [];
	});
	const caller = (callId: string, conversationId = web, taskId = 100 as TaskId) => ({ conversationId, taskId, callId });
	const list = (conversationId = web) => commit((tx) => listLeadNeedsIn(tx, { conversationId }));
	const queue = async () => (await read().snapshot(LeadWakes, ctx))?.queued ?? [];
	const receipts = async () => Object.values((await read().snapshot(Needs, ctx) as unknown as NeedsDoc).leadReceipts ?? {});
	const relay: ArriveLeadAnswerIn = async (tx, input) => { (await tx.doc(LeadWakes)).queued.push(input); };
	const take = (id: string | undefined, callId: string, answer: { text?: string; choice?: string } = { text: "Later" }, conversation = web) =>
		claimAsLead(id, answer, caller(callId, conversation), relay);
	const unread = { get text(): string { throw new Error("a refusal read the answer"); } };
	const forbidden = (id: string) => `${id} was not asked in your team: only the person answers it.`;
	const refuse = async (id: string, message: string, from = web) => {
		await assert.rejects(take(id, "refused", unread, from), { message });
		assert.ok(!(await list(from)).some((row) => row.id === id));
	};
	await run([901, 903]); // The latest recorded hand-off (902) is not the run's first input.

	await t.test("lists attributed words and duplicate labels by ID, then commits the exact run, take and receipt", async () => {
		const id = await ask(worker, { choices: ["Later", "Later"], words: false });
		assert.deepEqual(await list(), [{ id, kind: "decision", question: "Merge now?", askedBy: "Forge", conversationId: worker,
			source: "subchat", choices: [{ id: "c1", label: "Later" }, { id: "c2", label: "Later" }], words: false }]);
		for (const [answer, message] of [
			[{ text: "Later", choice: "c2" }, "Give either text or choice, not both."],
			[{ choice: "Later" }, `Choose one of ${id}'s choices by its id: c1, c2.`],
			[{ text: "Later" }, `${id} takes one of its choices, not words.`],
		] as const) await assert.rejects(take(id, "decision", answer), { message });
		const status = await take(id, "decision", { choice: "c2" });
		assert.equal(status, `Answered ${id} for the person. Sub-chat ${worker} is told it was you, not the person; the person sees it in the card's history.`);
		const text = "Answered by Web, your lead, not by the person. Your question: “Merge now?” Its choice: Later.";
		const label = `Answer to ${id}`;
		assert.deepEqual(await queue(), [{ needId: id, conversationId: worker, submissionId: 901, label, text,
			relay: { label, text: `Answer for sub-chat ${worker}:\n\n${text}\n\nThis answer has not been given to Forge, whose sub-chat may still be working: ` +
				`check whether it is before you continue it. To carry on with the answer, continue the sub-chat: delegate with chat: ${worker}.` } }]);
		assert.deepEqual(await list(), []);
		await commit(async (tx) => { const doc = await needsIn(tx); assert.equal(doc.items[id], undefined); assert.equal(doc.origins, undefined); });
		await assert.rejects(claim(id, { kind: "decision", choice: "c1" }), { message: GONE });
		await changeTree(({ teams }) => Object.assign(teams[team]!, { confirmedName: "Renamed" }));
		await restart();
		await boot();
		assert.equal(await take(id, "decision", unread), status);
		await assert.rejects(take(id, "different", { choice: "c1" }), { message: GONE });
		await assert.rejects(claimAsLead(id, unread, caller("decision", web, 101 as TaskId), relay), { message: GONE });
		const history = await commit((tx) => leadAnsweredIn(tx, async () => true));
		assert.deepEqual(history, [{ need: id, kind: "decision", question: "Merge now?", askedBy: "Forge", lead, team, confirmedName: "Web", answer: "Later", at: history[0]?.at }]);
		assert.equal((await queue()).length, 1);
	});

	// Placement of an unmarked `answer` arrival (held by limits, preview off and pause, moved by Start fresh) is
	// wakeplacement.ts's: it reads only the item's `person` mark, never its kind or who put it. So is steering a sub-chat's
	// run with it, or relaying it to the parent, by its private `relay` (P5f2a); here, what the claim commits for both.
	await t.test("the dormant arrival gives a lead asker an unmarked wake, and a sub-chat's run its bound answer, once each", async () => {
		const real = (id: string | undefined, callId: string, answer: { text?: string; choice?: string } = { text: "Later" }) =>
			claimAsLead(id, answer, caller(callId), leadAnswerArrivalIn);
		const wakes = async () => { const doc = await read().snapshot(Wakes, ctx); return { arrived: doc?.arrived ?? {}, seen: doc?.seen ?? {} }; };
		const shared = async () => JSON.stringify([await read().snapshot(Teams, ctx), await read().snapshot(Projects, ctx)]);
		const storedCard = (id: string) => commit(async (tx) => { const doc = await needsIn(tx); return JSON.stringify([doc.items[id], doc.origins?.[id]]); });

		const id = await ask(apiLead);
		const { askedBy } = (await list()).find((row) => row.id === id)!;
		const [before, others, queued] = [await shared(), (await wakes()).arrived[String(worker)], await queue()];
		assert.equal((await wakes()).arrived[String(apiLead)], undefined);
		const status = await real(id, "lead-asker");
		assert.equal(status, `Answered ${id} for the person. ${askedBy} is told it was you, not the person; the person sees it in the card's history.`);
		const key = `answer:${id}`;
		const text = "Answered by Renamed, your lead, not by the person. Your question: “Merge now?” Its answer: Later.";
		const once = async () => {
			const doc = await wakes();
			const arrived = doc.arrived[String(apiLead)];
			assert.deepEqual(arrived, [{ key, kind: "answer", ref: id, label: `Answer to ${id}`, ended: "was answered", text, at: arrived?.[0]?.at }],
				"exactly the lead's words, not the person's: no person, relay, news or confirmed reading");
			assert.equal(typeof doc.seen[key], "number");
			assert.deepEqual(doc.arrived[String(worker)], others);
			return arrived;
		};
		const first = await once();
		assert.equal(await shared(), before, "no team or project news, and no other change of either");
		assert.deepEqual(await queue(), queued, "the stand-in relay is not used");
		assert.equal((await receipts()).filter(({ row }) => row.need === id).length, 1);
		assert.ok(!(await list()).some((row) => row.id === id));
		await assert.rejects(claim(id, { kind: "question", text: "Person" }), { message: GONE });
		await restart();
		await boot();
		assert.equal(await real(id, "lead-asker", unread), status, "the same call replays its receipt after reopening");
		await assert.rejects(real(id, "another-call", { text: "Again" }), { message: GONE });
		assert.deepEqual(await once(), first, "replay adds no second wake");
		assert.equal((await receipts()).filter(({ row }) => row.need === id).length, 1);

		// A proof that is missing, partial, forged or not this conversation's is never guessed at: the claim rolls back whole
		// and the card waits, so that it can still be answered. No receipt is kept, so the same call is judged again.
		type Input = Parameters<ArriveLeadAnswerIn>[1];
		const tamper = (change: (input: Input) => Input): ArriveLeadAnswerIn => (tx, input) => leadAnswerArrivalIn(tx, change(input));
		const unproved = (id: string) => `pi² cannot prove where the answer to ${id} goes: leave it for the person.`;
		const unchanged = async (id: string, judged: () => Promise<unknown>, message: string, why: string, listed = true) => {
			const before = [await storedCard(id), await receipts(), await wakes(), await queue(), await shared()];
			for (const _ of [1, 2]) await assert.rejects(judged(), { message }, why);
			assert.deepEqual([await storedCard(id), await receipts(), await wakes(), await queue(), await shared()], before,
				`${why}: the card, its origin, receipts, wakes and news are as they were`);
			assert.equal((await list()).some((row) => row.id === id), listed, `${why}: listed while it can be answered`);
		};
		const forged = await ask(apiLead);
		for (const [why, change] of [
			["a lead asker's answer with a run", (input) => ({ ...input, submissionId: 901 })],
			["a lead asker's answer with a relay", (input) => ({ ...input, relay: { label: "x", text: "y" } })],
		] as [string, (input: Input) => Input][]) await unchanged(forged, () => claimAsLead(forged, { text: "Later" }, caller(why), tamper(change)), unproved(forged), why);
		await real(forged, "forged-then-real");
		const leads = (await wakes()).arrived[String(apiLead)]!;
		assert.deepEqual(leads.map(({ key, relay }) => ({ key, relay })), [{ key, relay: undefined }, { key: `answer:${forged}`, relay: undefined }], "the card was not lost");

		const sub = await ask();
		for (const [why, change] of [
			["no relay", ({ relay: _, ...input }) => input],
			["no asking run", ({ submissionId: _, ...input }) => input],
			["neither", ({ relay: _, submissionId: __, ...input }) => input],
			["another run", (input) => ({ ...input, submissionId: 903 })],
			["not a run", (input) => ({ ...input, submissionId: 901.5 })],
			["an empty relay", (input) => ({ ...input, relay: { ...input.relay!, text: "" } })],
		] as [string, (input: Input) => Input][]) await unchanged(sub, () => claimAsLead(sub, { text: "Later" }, caller(why), tamper(change)), unproved(sub), why);
		// The claim's own predicate still decides first: a replaced run is refused before any arrival is tried.
		await run([902]);
		await unchanged(sub, () => real(sub, "replaced", unread),
			`Sub-chat ${worker}'s run has ended, so your answer would come back to you: continue the sub-chat with delegate, or leave ${sub} for the person.`, "a replaced run", false);
		await run([901, 903]);
		assert.ok((await list()).some((row) => row.id === sub), "listed again once the run that asked is going");

		// Proved: the lead's words, bound in the private relay to the run that asked and going (901), never to the hand-off
		// (903), with the person's answer's advice for the parent. No person, confirmed reading or news, and no new start.
		const [beforeSub, workerBefore] = [await shared(), (await wakes()).arrived[String(worker)] ?? []];
		const subStatus = await real(sub, "sub-chat");
		assert.equal(subStatus, `Answered ${sub} for the person. Sub-chat ${worker} is told it was you, not the person; the person sees it in the card's history.`);
		const advice = `This answer has not been given to Forge, whose sub-chat may still be working: check whether it is before you continue it. To carry on with the answer, continue the sub-chat: delegate with chat: ${worker}.`;
		const bound = async () => {
			const doc = await wakes();
			const given = (doc.arrived[String(worker)] ?? []).filter((each) => each.ref === sub);
			assert.deepEqual(given, [{ key: `answer:${sub}`, kind: "answer", ref: sub, label: `Answer to ${sub}`, ended: "was answered", text,
				relay: { label: `Answer to ${sub}`, text: `Answer for sub-chat ${worker}:\n\n${text}\n\n${advice}`, submissionId: 901 }, at: given[0]?.at }],
				"exactly the lead's words and relay: no person, news or confirmed reading");
			assert.deepEqual(doc.arrived[String(worker)], [...workerBefore, ...given], "one arrival, after what was there");
			assert.equal(typeof doc.seen[`answer:${sub}`], "number");
			assert.deepEqual(doc.arrived[String(apiLead)], leads);
			return given;
		};
		const given = await bound();
		assert.equal(await shared(), beforeSub, "no team or project news");
		assert.deepEqual(await queue(), queued, "the stand-in relay is not used");
		assert.deepEqual((await read().snapshot(LiveDoc, worker as ConversationId, ctx))?.run?.inputs, [901, 903], "no new start");
		const subReceipts = (await receipts()).filter(({ row }) => row.need === sub);
		assert.equal(subReceipts.length, 1);
		assert.ok(!JSON.stringify(subReceipts).includes("submissionId") && ![subStatus, text, ...(await list()).map((row) => JSON.stringify(row))].some((words) => words.includes("901")),
			"the asking run is kept in the relay alone");
		await commit(async (tx) => { const doc = await needsIn(tx); assert.equal(doc.items[sub], undefined); assert.equal(doc.origins?.[sub], undefined); });
		await assert.rejects(claim(sub, { kind: "question", text: "Person" }), { message: GONE });
		await restart();
		await boot();
		assert.equal(await real(sub, "sub-chat", unread), subStatus, "the same call replays its receipt after reopening");
		await assert.rejects(real(sub, "another-sub-call", { text: "Again" }), { message: GONE });
		assert.deepEqual(await bound(), given, "replay adds no second arrival");
		assert.equal((await receipts()).filter(({ row }) => row.need === sub).length, 1);

		// The person's own answer to a sub-chat is as it was: marked theirs, with news for when it is given, the same run in
		// its relay, and the same advice for the parent.
		const personal = await ask();
		await claim(personal, { kind: "question", text: "Person" });
		const theirs = (await wakes()).arrived[String(worker)]!.filter((each) => each.ref === personal);
		assert.equal(theirs.length, 1);
		const [mine] = theirs;
		assert.deepEqual({ person: mine!.person, label: mine!.label, text: mine!.text, submissionId: mine!.relay?.submissionId, news: mine!.relay?.news?.projectId },
			{ person: true, label: "the question “Merge now?”", text: answerText("Merge now?", "Person"), submissionId: 901, news: projectId });
		assert.ok(mine!.relay!.text.startsWith(`The person answered the question Forge asked in sub-chat ${worker}`) && mine!.relay!.text.endsWith(`\n\n${advice}`));
	});

	await t.test("rolls back the take, origin, receipt and fixture wake together; delivery isn't clipped", async () => {
		await run([910], true); // A nested tool, with no hand-off matching this first input.
		const id = await ask();
		const start = [(await queue()).length, (await receipts()).length];
		const broken: ArriveLeadAnswerIn = async (tx, item) => { await relay(tx, item); throw new Error("relay failure"); };
		await assert.rejects(claimAsLead(id, { text: "not taken" }, caller("rollback"), broken), { message: "relay failure" });
		assert.ok((await list()).some((row) => row.id === id));
		assert.deepEqual([(await queue()).length, (await receipts()).length], start);
		for (const text of ["", " ", "x".repeat(20_001)]) await assert.rejects(take(id, "rollback", { text }), { message: "An answer must be 1 to 20,000 characters." });
		const workerName = (name: string) => commit(async (tx) => { (await tx.doc(Agents)).agents.forge!.name = name; });
		await workerName("F".repeat(99) + "🪶g");
		const text = "x".repeat(1_998) + "🪶" + "x".repeat(18_000);
		await take(id, "rollback", { text });
		await workerName("Forge");
		const wake = (await queue()).at(-1)!;
		assert.equal(wake.submissionId, 910);
		assert.ok(wake.text.endsWith(text + "."));
		const row = (await receipts()).find(({ row }) => row.need === id)?.row;
		assert.equal(row?.answer, "x".repeat(1_998) + "…");
		assert.equal(row?.askedBy, "F".repeat(99));
	});

	await t.test("person/lead, lead/lead and withdraw have one durable winner", async () => {
		const person = (id: string) => claim(id, { kind: "question", text: "Person answer" });
		for (const winner of ["person", "lead", "another lead"] as const) {
			const id = await ask();
			const start = (await queue()).length;
			const leadCall = () => take(id, `race-${winner}`);
			const otherCall = () => winner === "another lead" ? take(id, "other-lead-call") : person(id);
			const order = winner === "person" ? [otherCall, leadCall] : [leadCall, otherCall];
			const [won, lost] = await Promise.allSettled(order.map((call) => call()));
			assert.equal(won?.status, "fulfilled");
			assert.deepEqual(lost, { status: "rejected", reason: new Error(GONE) });
			const leadWakes = (await queue()).filter((item) => item.needId === id);
			const personWakes = (await read().snapshot(Wakes, ctx))?.arrived[String(worker)]?.filter((item) => item.ref === id) ?? [];
			assert.equal(leadWakes.length + personWakes.length, 1);
			assert.equal((await queue()).length - start, winner === "person" ? 0 : 1);
			assert.equal((await receipts()).filter(({ row }) => row.need === id).length, leadWakes.length);
		}
		const withdrawn = await ask();
		assert.ok((await list()).some((row) => row.id === withdrawn));
		await Promise.all([commit((tx) => withdrawNeed(tx, withdrawn)), assert.rejects(take(withdrawn, "withdrawn", unread), { message: GONE })]);
		assert.ok(!(await queue()).some((item) => item.needId === withdrawn));
		await assert.rejects(take(undefined, "missing", unread), { message: "Name the item to answer: need, as n12." });
	});

	await t.test("both readers apply inherited switches and reject wrong scope, moves, rotation and archived projects", async () => {
		await changeTree(({ teams }) => Object.assign(teams[otherTeam]!, { confirmedName: "API" }));
		const askedId = await ask(apiLead);
		const { id, askedBy } = (await list()).find((row) => row.id === askedId)!;
		assert.equal(askedBy, "API");
		await changeTree(({ teams }) => { teams[team]!.withoutAsking.answerQuestions = false; });
		await refuse(id, `Answering for the person is off for Renamed: ${id} waits for the person.`);
		await changeTree((entry) => { entry.teams[team]!.withoutAsking.answerQuestions = true; entry.answerQuestions = true; });
		await refuse(id, `${id} was asked by a lead under you: only the person answers it.`, top);
		await changeTree(({ teams }) => { teams[otherTeam]!.above = projectId; });
		await refuse(id, GONE);
		await changeTree(({ teams }) => { teams[otherTeam]!.above = team; teams[team]!.conversation = earlier; teams[team]!.earlier = [web]; });
		await refuse(id, forbidden(id));
		assert.ok((await list(earlier)).some((row) => row.id === id));
		await commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.archivedAt = 1; });
		await refuse(id, forbidden(id), earlier);
		await commit(async (tx) => { delete (await tx.doc(Projects)).projects[projectId]!.archivedAt; });
		assert.equal(await take(id, "lead-recipient", { text: "Yes" }, earlier),
			`Answered ${id} for the person. API is told it was you, not the person; the person sees it in the card's history.`);
		assert.equal((await queue()).at(-1)?.conversationId, apiLead);
		assert.equal((await queue()).at(-1)?.submissionId, undefined);
		assert.equal((await queue()).at(-1)?.relay, undefined);
		const nestedWorker = await commit(async (tx) => {
			const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			const library = (await tx.doc(Library)).conversations;
			library[id] = { ...library[apiLead]!, parent: apiLead };
			Object.assign(await tx.doc(LiveDoc, id as ConversationId), { run: { inputs: [920] }, tools: [{ taskId: 71 }] });
			return id;
		});
		await boot();
		const deeper = await ask(nestedWorker);
		await refuse(deeper, `${deeper} was asked under API: API answers it, if the person allowed it, or the person.`, earlier);
		await changeTree((entry) => { entry.answerQuestions = false; });
		const old = (await list(apiLead)).find((row) => row.id === deeper);
		assert.ok(old, "the top switch doesn't cap a lead");
		await changeTree(({ teams }) => { teams[team]!.withoutAsking.answerQuestions = false; });
		await refuse(old.id, `Answering for the person is off for API: ${deeper} waits for the person.`, apiLead);
		await changeTree(({ teams }) => { teams[team]!.withoutAsking.answerQuestions = true; });
		await take(deeper, "nested-team", { text: "Yes" }, apiLead);
		await changeTree(({ teams }) => { teams[team]!.conversation = web; teams[team]!.earlier = [earlier]; });
	});

	await t.test("a second project's card is invisible and answers exactly like a missing card", async () => {
		const card = await commit(async (tx) => {
			const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			(await tx.doc(Projects)).projects.foreign = project("foreign", { conversation: id });
			(await tx.doc(Library)).conversations[id] = meta("Foreign", { projectId: "foreign" });
			return putNeed(tx, { projectId: "foreign", conversationId: id, callId: null, kind: "rule", text: "Private", binds: "everyone", why: null });
		});
		await refuse(card.id, GONE);
		await refuse("n999999", GONE);
	});

	await t.test("an ended or replaced run is not eligible, even if a newer tool or hand-off exists", async () => {
		const askedId = await ask();
		const { id } = (await list()).find((row) => row.id === askedId)!;
		const message = `Sub-chat ${worker}'s run has ended, so your answer would come back to you: continue the sub-chat with delegate, or leave ${id} for the person.`;
		await run();
		await refuse(id, message);
		await run([902]);
		await refuse(id, message);
		const noSlot = await ask(worker, {}, 99);
		await refuse(noSlot, message.replace(id, noSlot));
		assert.ok(!(await queue()).some((item) => item.needId === id || item.needId === noSlot));
	});

	await t.test("forbidden kinds, provenance, watcher and forPerson are refused before reading the answer", async () => {
		const privateId = await ask(worker, { for_person: true });
		await refuse(privateId, `${privateId} is for the person alone, as its asker said.`);
		const watch = await ask(apiLead);
		watcher = otherTeam;
		await refuse(watch, `${watch} was asked by API, which reads outside text: only the person answers it.`);
		watcher = undefined;
		const base = { projectId, conversationId: worker, callId: null };
		const forbiddenCards = await commit(async (tx) => {
			const put = (data: object) => putNeed(tx, { ...base, ...data } as never);
			const doc = await needsIn(tx);
			// Retained registered rows stand in for the nine owners, which are not wired here.
			doc.registeredItems = {};
			const cards = [];
			for (const kind of personOnlyKinds) {
				const named = definePersonOnlyKind(kind);
				cards.push({ id: (await put({ kind, data })).id, reason: `is ${named}` });
			}
			for (const [fields, reason] of [
				[{ kind: "question", question: "legacy" }, "was not put with needs_you"],
				[{ kind: "decision", question: "present", choices: [], words: true, presentation: { conversationId: worker, presentation: "p", version: 1 } }, "was not put with needs_you"],
				[{ kind: "reach", change: {} }, "is a request for more reach"],
				[{ kind: "rule", text: "rule", binds: "everyone" }, "is a proposed rule"],
				[{ kind: "limit", start, limit: {} }, "is a start held back by a limit"],
			]) cards.push({ id: (await put(fields as object)).id, reason });
			return cards;
		});
		for (const { id, reason } of forbiddenCards) await refuse(id, `${id} ${reason}: only the person answers it.`);
		for (const [id, kind, choices, reason] of [
			["90", "approval", undefined, "is a request for approval"], ["91", "question", undefined, "is a question its agent waits on"],
			["92", "question", [{ id: "c1", label: "Present" }], "was not put with needs_you"],
		] as const) {
			const answered = waitingInbox.ask({ id, kind, conversationId: worker, callId: id, tool: choices === undefined ? "ask_user" : "present",
				arguments: {}, question: "Inbox words", createdAt: 1, ...(choices === undefined ? {} : { choices: [...choices] }) }, { memo: async () => undefined } as never, ctx);
			await until("the blocking card is still waiting", () => waitingInbox.get(id) !== undefined);
			await refuse(id, `${id} ${reason}: only the person answers it.`);
			assert.ok(waitingInbox.get(id));
			await claim(id, kind === "approval" ? { kind, decision: "deny" } : choices === undefined ? { kind, text: "person" } : { kind: "decision", choice: "c1" });
			await answered;
		}
	});

	await t.test("preview and the top's own switch gate its own worker, with attribution by role", async () => {
		const topWorker = await commit(async (tx) => {
			const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			const library = (await tx.doc(Library)).conversations;
			library[id] = { ...library[top]!, parent: top };
			Object.assign(await tx.doc(LiveDoc, id as ConversationId), { run: { inputs: [930] }, tools: [{ taskId: 71 }] });
			return id;
		});
		await boot();
		const id = await ask(topWorker);
		await refuse(id, `Answering for the person is off for Orchestrator: ${id} waits for the person.`, top);
		await changeTree((entry) => { entry.answerQuestions = true; });
		assert.ok((await list(top)).some((row) => row.id === id));
		await commit(async (tx) => { (await tx.doc(Teams)).preview!.on = false; });
		await refuse(id, forbidden(id), top);
		await preview();
		await take(id, "top", { text: "Yes" }, top);
		assert.match((await queue()).at(-1)!.text, /^Answered by Orchestrator, your lead, not by the person\./);
		const row = (await receipts()).find(({ row }) => row.need === id)!.row;
		assert.ok(!Object.hasOwn(row, "team") && !Object.hasOwn(row, "confirmedName"));
		assert.notEqual(row.lead, "Orchestrator");
	});

	await t.test("history is newest first, capped after visibility, and leaves out old or invisible references", async () => {
		const now = Date.now() + 10_000;
		await commit(async (tx) => {
			const doc = await needsIn(tx);
			const receipt = Object.values(doc.leadReceipts ?? {})[0]!;
			for (let i = 0; i < 103; i++) doc.leadReceipts![`fixture-${i}`] = { ...receipt,
				refs: { ...receipt.refs, asker: i === 102 ? -1 : worker }, row: { ...receipt.row, need: `n${i + 200}`, at: now - 103 + i } };
			doc.leadReceipts!.old = { ...receipt, refs: { ...receipt.refs, asker: -2 }, row: { ...receipt.row, at: now - 8 * 86_400_000 } };
		});
		const history = (visible: number) => commit((tx) => leadAnsweredIn(tx, async (_tx, refs) => refs.asker === visible, now));
		assert.deepEqual((await history(worker)).map(({ need }) => need), Array.from({ length: 100 }, (_, i) => `n${301 - i}`));
		assert.deepEqual(await history(0), []);
		assert.deepEqual(await history(-2), []);
	});

	await t.test("a write ages out receipts and keeps the newest 200 per project without breaking their replay", async (t) => {
		const now = Date.now();
		let clock = now - 30 * 86_400_000 - 1;
		t.mock.method(Date, "now", () => clock);
		await commit(async (tx) => { delete (await needsIn(tx)).leadReceipts; });
		const age = await ask();
		const agedStatus = await take(age, "age");
		assert.equal(await take(age, "age", unread), agedStatus);
		clock = now;
		const cap = await ask();
		await take(cap, "cap");
		assert.equal((await receipts()).length, 1, "age alone prunes below the cap");
		await assert.rejects(take(age, "age", unread), { message: GONE });
		clock++;
		const keep = await ask();
		const status = await take(keep, "keep");
		await commit(async (tx) => {
			const doc = await needsIn(tx);
			const receipt = Object.values(doc.leadReceipts!)[0]!;
			for (let i = 0; i < 198; i++) doc.leadReceipts![`cap-${i}`] = { ...receipt, row: { ...receipt.row, need: `n${i + 500}`, at: clock + 1 } };
			doc.leadReceipts!.foreign = { ...receipt, refs: { ...receipt.refs, projectId: "foreign" } };
		});
		clock += 2;
		await take(await ask(), "prune");
		assert.equal((await receipts()).filter((r) => r.refs.projectId === projectId).length, 200);
		assert.equal((await receipts()).filter((r) => r.refs.projectId === "foreign").length, 1);
		assert.equal(await take(keep, "keep", unread), status);
		await assert.rejects(take(cap, "cap", unread), { message: GONE });
	});

	await t.test("the recipient's answered part masks a device's words before cutting, drops unseen rows before its bounds", async () => {
		await commit(async (tx) => { delete (await needsIn(tx)).leadReceipts; });
		await run([940]);
		const part = leadAnsweredPart(maskForDevice);
		// The Mac's and a device's reads keep their list type; only the socket's is undefined (checked below).
		const view = (viewer: Exclude<TeamsViewer, "socket">, options: { mask?: (text: string) => string; now?: number; project?: string; row?: (row: TeamsRow) => TeamsRow } = {}) => commit(async (tx) => {
			const row = (await teamsEventIn(tx, viewer, false)).projects[projectId]!;
			const read = options.mask === undefined && options.now === undefined ? part : leadAnsweredPart(options.mask ?? maskForDevice, () => options.now ?? Date.now());
			return read(tx, viewer, options.project ?? projectId, options.row?.(row) ?? row);
		});
		const needsOf = async (viewer: Exclude<TeamsViewer, "socket">, options?: Parameters<typeof view>[1]) => (await view(viewer, options)).map(({ need }) => need);
		const setName = (name: string) => commit(async (tx) => { (await tx.doc(Agents)).agents.forge!.name = name; });
		// Synthetic key shapes across each cut: what is cut first and masked after keeps a part of the key.
		const key = (c: string) => `ghp_${c.repeat(36)}`;
		const name = `${"F".repeat(90)} ${key("B")}`;
		const crossing = `${"a".repeat(1_990)} ${key("A")} done`;
		const pair = `${"b".repeat(1_984)} ${key("D")}-🪶tail`; // Masked, the pair straddles the cut.
		await setName(name);
		const first = await ask();
		const status = await take(first, "part-first", { text: crossing });
		await setName("Forge");
		const second = await ask();
		await take(second, "part-second", { text: pair });
		assert.equal(await take(first, "part-first", unread), status, "replay is unchanged");
		assert.ok((await queue()).some((item) => item.needId === first && item.text.endsWith(`Its answer: ${crossing}.`)), "delivery is whole");
		const stored = Object.fromEntries((await receipts()).map((receipt) => [receipt.row.need, receipt]));
		assert.deepEqual(stored[first]!.whole, { answer: crossing, askedBy: name });
		assert.deepEqual(stored[second]!.whole, { answer: pair });
		const macFirst = `${"a".repeat(1_990)} ghp_AAAA…`;
		assert.equal(stored[first]!.row.answer, macFirst);
		assert.match(maskForDevice(macFirst), /ghp_A/, "masking after the cut would leak a part");
		const mac = await view("mac");
		const at = (need: string) => stored[need]!.row.at;
		const common = { kind: "question", question: "Merge now?", lead, team, confirmedName: "Renamed" };
		assert.deepEqual(mac, [
			{ need: second, ...common, askedBy: "Forge", answer: `${pair.slice(0, 1_999)}…`, at: at(second) },
			{ need: first, ...common, askedBy: name.slice(0, 100), answer: macFirst, at: at(first) },
		]);
		// A script on the socket: no part at all, decided before the commit, a receipt, the row, the clock or the mask is read.
		const untouched = <T extends object>(what: string) => new Proxy({} as T, { get: (_target, key) => assert.fail(`the socket's read touched ${what}.${String(key)}`) });
		const blind = leadAnsweredPart(() => assert.fail("the socket's read masked"), () => assert.fail("the socket's read asked the clock"));
		for (const read of [part, blind]) {
			const socket: Promise<undefined> = read(untouched<Tx>("tx"), "socket", projectId, untouched<TeamsRow>("row"));
			assert.equal(await socket, undefined);
			const anyViewer: TeamsViewer = "socket";
			assert.equal(await read(untouched<Tx>("tx"), anyViewer, "elsewhere", untouched<TeamsRow>("row")), undefined, "as a viewer of the union type");
		}
		assert.deepEqual(await commit(async (tx) => part(tx, "socket", projectId, (await teamsEventIn(tx, "socket", false)).projects[projectId]!)), undefined);
		assert.deepEqual(await view("mac"), mac, "the Mac's read is as it was after the socket's");
		const device = await view("device");
		assert.deepEqual(device, [
			{ need: second, kind: "question", question: "Merge now?", askedBy: "Forge", lead, team, confirmedName: "Renamed", answer: `${"b".repeat(1_984)} [key hidden]-…`, at: at(second) },
			{ need: first, kind: "question", question: "Merge now?", askedBy: `${"F".repeat(90)} [key hidd`, lead, team, confirmedName: "Renamed", answer: `${"a".repeat(1_990)} [key hid…`, at: at(first) },
		]);
		for (const row of device) {
			assert.ok(row.answer.length <= 2_000 && (row.answer as string & { isWellFormed(): boolean }).isWellFormed());
			assert.doesNotMatch(JSON.stringify(row), /ghp_|whole/);
		}
		assert.deepEqual(await view("device", { mask: (text) => `${text}!` }), [], "a cut the transport's mask would change is left out");
		// A confirmed team name of 193 to 200 characters ending in a key's prefix grows past 200 once masked (#1383 P5f3d7):
		// cut after the whole mask, as who asked is, stable under the transport's mask, with nothing of the raw suffix; the
		// Mac's row keeps the stored name.
		const confirmedAs = (confirmedName: string) => commit(async (tx) => {
			for (const receipt of Object.values((await needsIn(tx)).leadReceipts ?? {})) receipt.row.confirmedName = confirmedName;
		});
		for (const [length, shown] of [[193, `${"W".repeat(188)} [key hidden`], [196, `${"W".repeat(191)} [key hid`], [200, `${"W".repeat(195)} [key`]] as const) {
			const long = `${"W".repeat(length - 5)} ASIA`;
			assert.equal(long.length, length);
			assert.ok(maskForDevice(long).length > 200, "masked, the name grows past 200");
			await confirmedAs(long);
			const rows = await view("device");
			assert.deepEqual(rows.map(({ need }) => need), [second, first], `${length}: no row left out`);
			for (const row of rows) {
				assert.equal(row.confirmedName, shown, `${length}: masked whole, then cut to 200`);
				assert.equal(maskForDevice(row.confirmedName!), row.confirmedName, "the transport's own mask changes nothing");
				assert.doesNotMatch(JSON.stringify(row), /ASIA|ghp_|whole/);
				assert.deepEqual(Object.keys(row), ["need", "kind", "question", "askedBy", "lead", "team", "confirmedName", "answer", "at"]);
			}
			assert.deepEqual(rows.map(({ confirmedName: _name, ...rest }) => rest), device.map(({ confirmedName: _name, ...rest }) => rest), "the rest as before");
			assert.deepEqual((await view("mac")).map(({ confirmedName }) => confirmedName), [long, long], "the Mac's rows: the stored name, unmasked");
		}
		await confirmedAs("Renamed");
		assert.deepEqual(await view("device"), device, "the name put back");

		// Stale and hidden references, each put back after.
		const hidden = async (what: string, change: (tx: Tx) => Promise<void>, undo: (tx: Tx) => Promise<void>) => {
			await commit(change);
			for (const viewer of ["mac", "device"] as const) assert.deepEqual(await needsOf(viewer), [], `${what} (${viewer})`);
			await commit(undo);
			assert.deepEqual(await needsOf("device"), [second, first], `${what} put back`);
		};
		const library = async (tx: Tx) => (await tx.doc(Library)).conversations;
		await hidden("asker put away", async (tx) => { (await library(tx))[worker]!.archivedAt = 1; }, async (tx) => { delete (await library(tx))[worker]!.archivedAt; });
		await hidden("answerer put away", async (tx) => { (await library(tx))[web]!.deleted = true; }, async (tx) => { delete (await library(tx))[web]!.deleted; });
		await hidden("asker moved", async (tx) => { (await library(tx))[worker]!.projectId = "elsewhere"; }, async (tx) => { (await library(tx))[worker]!.projectId = projectId; });
		const tree = async (tx: Tx) => (await tx.doc(Teams)).projects[projectId]!;
		await hidden("team removed", async (tx) => { (await tree(tx)).teams[team]!.removedAt = 1; }, async (tx) => { delete (await tree(tx)).teams[team]!.removedAt; });
		const agents = async (tx: Tx) => (await tx.doc(Agents)).agents;
		await hidden("lead removed", async (tx) => { (await agents(tx))[lead]!.removedAt = 1; }, async (tx) => { delete (await agents(tx))[lead]!.removedAt; });
		await hidden("lead of no project", async (tx) => { delete (await agents(tx))[lead]!.projectId; }, async (tx) => { (await agents(tx))[lead]!.projectId = projectId; });
		// Never the top team by fallback: each case leaves the answering team in place.
		await hidden("asker's agent missing", async (tx) => { delete (await agents(tx)).forge; }, async (tx) => { (await agents(tx)).forge = { ...(await agents(tx))[lead]!, id: "forge", name: "Forge" }; });
		await hidden("asker's agent removed", async (tx) => { (await agents(tx)).forge!.removedAt = 1; }, async (tx) => { delete (await agents(tx)).forge!.removedAt; });
		await hidden("asker runs as no agent", async (tx) => { delete (await library(tx))[worker]!.agentId; }, async (tx) => { (await library(tx))[worker]!.agentId = "forge"; });
		await hidden("asker's dangling membership", async (tx) => { (await tree(tx)).members.forge = "t-missing"; }, async (tx) => { (await tree(tx)).members.forge = team; });
		const third = "t-00000000-0000-0000-0000-000000000003";
		await hidden("asker's retained link under a removed team", async (tx) => {
			const entry = await tree(tx);
			entry.teams[third] = { ...entry.teams[otherTeam]!, id: third, above: otherTeam, lead: "forge" };
			entry.teams[otherTeam]!.removedAt = 1;
			entry.members.forge = third;
		}, async (tx) => {
			const entry = await tree(tx);
			delete entry.teams[third];
			delete entry.teams[otherTeam]!.removedAt;
			entry.members.forge = team;
		});
		await hidden("lead's dangling membership", async (tx) => { (await tree(tx)).members[lead] = "t-missing"; }, async (tx) => { (await tree(tx)).members[lead] = team; });
		await hidden("answerer runs as another agent", async (tx) => { (await library(tx))[web]!.agentId = "forge"; }, async (tx) => { (await library(tx))[web]!.agentId = lead; });
		// What still holds: a renamed lead, the answer from what is now an earlier conversation, and the top by its role.
		await commit(async (tx) => {
			(await agents(tx))[lead]!.name = "Renamed lead";
			Object.assign((await tree(tx)).teams[team]!, { conversation: earlier, earlier: [web] });
		});
		assert.deepEqual(await needsOf("device"), [second, first]);
		await commit(async (tx) => {
			const doc = await needsIn(tx);
			const receipt = Object.values(doc.leadReceipts!).find(({ row }) => row.need === first)!;
			const { team: _team, confirmedName: _name, ...row } = receipt.row;
			const at = Object.values(doc.leadReceipts!).find(({ row }) => row.need === second)!.row.at; // Ties sort by number.
			doc.leadReceipts!.top = { ...receipt, refs: { ...receipt.refs, answerer: top }, row: { ...row, need: "n700", lead: "test-top", at } };
		});
		for (const viewer of ["mac", "device"] as const) assert.deepEqual(await needsOf(viewer), ["n700", second, first], `a legitimate top placement (${viewer})`);
		await commit(async (tx) => { (await library(tx))[top]!.agentId = "forge"; });
		for (const viewer of ["mac", "device"] as const) assert.deepEqual(await needsOf(viewer), [second, first], `top answerer runs as another agent (${viewer})`);
		await commit(async (tx) => { (await library(tx))[top]!.agentId = "test-top"; });
		await commit(async (tx) => {
			delete (await needsIn(tx)).leadReceipts!.top;
			(await agents(tx))[lead]!.name = lead;
			Object.assign((await tree(tx)).teams[team]!, { conversation: web, earlier: [earlier] });
		});
		const withoutTeam = (row: TeamsRow) => ({ ...row, teams: row.teams.filter(({ id }) => id !== team) });
		assert.deepEqual(await needsOf("device", { row: withoutTeam }), [], "a team the recipient's row leaves out");
		assert.deepEqual(await needsOf("mac", { project: "elsewhere" }), [], "another project's row");

		// Limits: unseen rows go before the 7 days and 100 rows bound; legacy receipts and raw stored fields.
		const now = Date.now() + 10_000;
		await commit(async (tx) => {
			const doc = await needsIn(tx);
			const receipt = doc.leadReceipts![Object.keys(doc.leadReceipts!).find((key) => doc.leadReceipts![key]!.row.need === first)!]!;
			for (let i = 0; i < 104; i++) doc.leadReceipts![`limit-${i}`] = { ...receipt,
				refs: { ...receipt.refs, asker: i >= 100 ? -1 : worker }, row: { ...receipt.row, need: `n${300 + i}`, at: now - 500 + i } };
			doc.leadReceipts!.old = { ...receipt, row: { ...receipt.row, need: "n500", at: now - 7 * 86_400_000 - 1 } };
			doc.leadReceipts!.future = { ...receipt, row: { ...receipt.row, need: "n501", at: now + 1 } };
		});
		const newest = Array.from({ length: 100 }, (_, i) => `n${399 - i}`);
		for (const viewer of ["mac", "device"] as const) assert.deepEqual(await needsOf(viewer, { now }), newest);
		// The cut-off as it holds today, read at a given time: a row exactly 7 days old and one at that time are shown; one a
		// millisecond older, or dated after it (a clock put back), is not, until the time given reaches it. Nothing sends the
		// event again as a row ages out or comes due: that expiry is the next part's.
		await commit(async (tx) => {
			const doc = await needsIn(tx);
			for (const key of Object.keys(doc.leadReceipts!)) if (key.startsWith("limit-")) delete doc.leadReceipts![key];
			const receipt = doc.leadReceipts!.old!;
			doc.leadReceipts!.edgeOld = { ...receipt, row: { ...receipt.row, need: "n502", at: now - 7 * 86_400_000 } };
			doc.leadReceipts!.edgeNow = { ...receipt, row: { ...receipt.row, need: "n503", at: now } };
		});
		for (const viewer of ["mac", "device"] as const) {
			assert.deepEqual(await needsOf(viewer, { now }), ["n503", second, first, "n502"], `both edges in, past either out (${viewer})`);
			assert.deepEqual(await needsOf(viewer, { now: now + 1 }), ["n501", "n503", second, first], `the future row once due, the oldest gone (${viewer})`);
			assert.deepEqual(await needsOf(viewer, { now: now - 1 }), [second, first, "n502", "n500"], `a row at a later time not yet shown, the cut-off's edge with it (${viewer})`);
		}
		for (const at of [now, now + 1, now + 8 * 86_400_000]) {
			const read = leadAnsweredPart(maskForDevice, () => at);
			assert.equal(await commit(async (tx) => read(tx, "socket", projectId, (await teamsEventIn(tx, "socket", false)).projects[projectId]!)), undefined, `the socket at ${at - now}`);
		}
		assert.deepEqual(await needsOf("mac", { now: now + 8 * 86_400_000 }), [], "all aged out when read 8 days on");
		await commit(async (tx) => {
			const doc = await needsIn(tx);
			for (const key of Object.keys(doc.leadReceipts!)) if (["old", "future", "edgeOld", "edgeNow"].includes(key)) delete doc.leadReceipts![key];
			const cut = Object.values(doc.leadReceipts!).find(({ row }) => row.need === first)!;
			const { whole: _cut, ...legacyCut } = cut;
			const { whole: _short, ...legacyShort } = Object.values(doc.leadReceipts!).find(({ row }) => row.need === second)!;
			const tied = legacyShort.row.at; // Ties sort by number, so the order is fixed.
			doc.leadReceipts!.legacyCut = { ...legacyCut, row: { ...legacyCut.row, need: "n600", at: tied } };
			doc.leadReceipts!.legacyShort = { ...legacyShort, row: { ...legacyShort.row, need: "n601", answer: `Short ${key("C")}`, raw: "not sent" } as never };
		});
		assert.deepEqual(await needsOf("mac"), ["n601", "n600", second, first]);
		const legacy = await view("device");
		assert.deepEqual(legacy.map(({ need }) => need), ["n601", second, first], "a legacy row that may have been cut is left out");
		assert.equal(legacy[0]!.answer, "Short [key hidden]");
		for (const viewer of ["mac", "device"] as const) for (const row of await view(viewer)) {
			assert.deepEqual(Object.keys(row), ["need", "kind", "question", "askedBy", "lead", "team", "confirmedName", "answer", "at"]);
		}
	});

	// The handler `team` `answer` registers at cutover, unregistered here: the claim through it is the one above, with the
	// real arrival, keyed by the tool execution's own conversation, task and call.
	await t.test("team answer's dormant handler: the call's identity, the claim's order, replay and refusals", async () => {
		const handler: TeamActionHandler = teamAnswerAction;
		await run([950]);
		// The caller the tool checked in an earlier commit, and the tool's harness and hooks, are never touched; the
		// arguments carry another conversation, task and call, which are never read.
		const untouched = (what: string) => new Proxy({}, { get: (_target, key) => assert.fail(`the handler read ${what}.${String(key)}`) });
		const stale = untouched("caller") as TeamCaller;
		const site = (callId: string, conversationId = web, task = 300 as TaskId) => Object.freeze({ conversationId, task, callId, context: ctx,
			api: untouched("site.api"), changed: () => assert.fail("changed"), linksChanged: () => assert.fail("linksChanged") }) as unknown as TeamWriteSite;
		let reads: string[] = [];
		const forged = { action: "answer", conversationId: apiLead, taskId: 7, task: 7, callId: "forged", team: otherTeam, projectId: "foreign" };
		const answer = (fields: object, callId: string, conversationId?: number) => {
			reads = [];
			const args = new Proxy({ ...forged, ...fields }, { get: (target, key) => { reads.push(String(key)); return Reflect.get(target, key); } });
			return handler(stale, args as never, site(callId, conversationId));
		};
		const readOnce = () => assert.deepEqual(reads, ["need", "text", "choice"], "each answer field read once, and nothing else");
		const refused = async (fields: object, message: string, callId: string, conversationId?: number) => {
			await assert.rejects(answer(fields, callId, conversationId), { message }, JSON.stringify(fields));
			readOnce();
		};
		const arrivals = async (id: string) => Object.entries((await read().snapshot(Wakes, ctx))?.arrived ?? {})
			.flatMap(([conversation, items]) => items.filter((item) => item.ref === id).map((item) => ({ conversation: Number(conversation), ...item })));
		const receiptsOf = async (id: string) => Object.entries((await read().snapshot(Needs, ctx) as unknown as NeedsDoc).leadReceipts ?? {}).filter(([, { row }]) => row.need === id);
		const waits = async (id: string, why: string) => {
			assert.ok((await list()).some((row) => row.id === id), `${why}: still listed`);
			assert.deepEqual([await arrivals(id), await receiptsOf(id)], [[], []], `${why}: no arrival or receipt`);
		};
		const keyOf = (callId: string, conversationId = web, task = 300) => JSON.stringify([conversationId, task, callId]);

		// A decision whose two choices share a label: answered by id, through the sub-chat's bound run.
		const decision = await ask(worker, { choices: ["Later", "Later"], words: false });
		assert.deepEqual((await list()).find((row) => row.id === decision)?.choices, [{ id: "c1", label: "Later" }, { id: "c2", label: "Later" }]);
		for (const [fields, message] of [
			[{}, "Name the item to answer: need, as n12."],
			[{ need: "", choice: "c2" }, "Name the item to answer: need, as n12."],
			[{ need: 12, choice: "c2" }, "Name the item to answer: need, as n12."],
			[{ need: "n999999", choice: "c2" }, GONE],
			[{ need: decision, text: "Later", choice: "c2" }, "Give either text or choice, not both."],
			[{ need: decision, choice: "Later" }, `Choose one of ${decision}'s choices by its id: c1, c2.`],
			[{ need: decision, choice: 2 }, `Choose one of ${decision}'s choices by its id: c1, c2.`],
			[{ need: decision }, `Choose one of ${decision}'s choices by its id: c1, c2.`],
			[{ need: decision, text: "Later" }, `${decision} takes one of its choices, not words.`],
		] as [object, string][]) await refused(fields, message, "decision");
		await waits(decision, "malformed fields");
		// The standing is worked out in the claim's commit, before the answer's form, whatever the caller was.
		await changeTree(({ teams }) => { teams[team]!.withoutAsking.answerQuestions = false; });
		await refused({ need: decision, text: "x", choice: "Later" }, `Answering for the person is off for Renamed: ${decision} waits for the person.`, "decision");
		await changeTree(({ teams }) => { teams[team]!.withoutAsking.answerQuestions = true; });
		await refused({ need: decision, choice: "c2" }, forbidden(decision), "decision", worker);
		await refused({ need: decision, choice: "c2" }, forbidden(decision), "decision", earlier);
		await refused({ choice: "c2" }, "Name the item to answer: need, as n12.", "decision", worker);
		await waits(decision, "changed standing");

		// The same call, refused until now, is judged afresh: no receipt was kept for a refusal.
		const status = `Answered ${decision} for the person. Sub-chat ${worker} is told it was you, not the person; the person sees it in the card's history.`;
		const result = await answer({ need: decision, choice: "c2" }, "decision");
		readOnce();
		assert.deepEqual(result, { text: status }, "the status alone, with no details");
		const text = "Answered by Renamed, your lead, not by the person. Your question: “Merge now?” Its choice: Later.";
		const label = `Answer to ${decision}`;
		const given = await arrivals(decision);
		assert.deepEqual(given, [{ conversation: worker, key: `answer:${decision}`, kind: "answer", ref: decision, label, ended: "was answered", text,
			relay: { label, text: `Answer for sub-chat ${worker}:\n\n${text}\n\nThis answer has not been given to Forge, whose sub-chat may still be working: ` +
				`check whether it is before you continue it. To carry on with the answer, continue the sub-chat: delegate with chat: ${worker}.`, submissionId: 950 }, at: given[0]?.at }],
			"one unmarked arrival, bound to the run that asked");
		const kept = await receiptsOf(decision);
		assert.deepEqual(kept.map(([key, { refs }]) => [key, refs]), [[keyOf("decision"), { projectId, asker: worker, answerer: web }]],
			"one receipt, keyed by the call's own conversation, task and call");
		assert.ok(!(await list()).some((row) => row.id === decision));
		await assert.rejects(claim(decision, { kind: "decision", choice: "c1" }), { message: GONE });

		// Replay: the same call answers the same, whatever its arguments now, and adds nothing; any other call is refused.
		const same = async () => {
			assert.deepEqual(await answer({ need: decision, choice: "c1" }, "decision"), { text: status });
			readOnce();
			assert.deepEqual([await arrivals(decision), await receiptsOf(decision)], [given, kept]);
		};
		await same();
		await refused({ need: decision, choice: "c2" }, GONE, "another-call");
		await assert.rejects(handler(stale, { action: "answer", need: decision, choice: "c2" }, site("decision", web, 301 as TaskId)), { message: GONE }, "another task");
		await restart();
		await boot();
		await same();
		// A caller no longer current gets no replay, and nothing changes; once current again, it does.
		await changeTree(({ teams }) => { teams[team]!.conversation = earlier; teams[team]!.earlier = [web]; });
		await refused({ need: decision, choice: "c2" }, forbidden(decision), "decision");
		await changeTree(({ teams }) => { teams[team]!.conversation = web; teams[team]!.earlier = [earlier]; });
		await same();

		// A question from the lead under it, in words passed through whole: a wake of that lead, with no relay.
		const question = await ask(apiLead);
		const { askedBy } = (await list()).find((row) => row.id === question)!;
		for (const [fields, message] of [
			[{ need: question }, "An answer must be 1 to 20,000 characters."],
			[{ need: question, text: "" }, "An answer must be 1 to 20,000 characters."],
			[{ need: question, text: 5 }, "An answer must be 1 to 20,000 characters."],
			[{ need: question, text: "x".repeat(20_001) }, "An answer must be 1 to 20,000 characters."],
			[{ need: question, choice: "c1" }, "An answer must be 1 to 20,000 characters."],
			[{ need: question, text: "Yes", choice: "c1" }, "Give either text or choice, not both."],
		] as [object, string][]) await refused(fields, message, "question");
		await waits(question, "malformed answer");
		const words = "After the release, “not” before";
		const answered = await answer({ need: question, text: words }, "question");
		readOnce();
		assert.deepEqual(answered, { text: `Answered ${question} for the person. ${askedBy} is told it was you, not the person; the person sees it in the card's history.` });
		const lead = await arrivals(question);
		assert.deepEqual(lead, [{ conversation: apiLead, key: `answer:${question}`, kind: "answer", ref: question, label: `Answer to ${question}`, ended: "was answered",
			text: `Answered by Renamed, your lead, not by the person. Your question: “Merge now?” Its answer: ${words}.`, at: lead[0]?.at }]);
		assert.deepEqual((await receiptsOf(question)).map(([key]) => key), [keyOf("question")]);
		assert.deepEqual(await answer({ need: question, text: "Changed" }, "question"), answered);
		assert.deepEqual(await arrivals(question), lead, "replay adds no second wake");
	});

	// Cutover's wiring, tried here alone and taken off after: the part in the real event producer, its row made by the real
	// handler's claim, never written by hand. Each reference, bound and legacy case of the part is the test above's.
	await t.test("the answered part, wired for this test, through the real event to the Mac and a device after the real handler", async () => {
		const events = () => commit(async (tx) => ({ mac: await teamsEventIn(tx, "mac"), device: await teamsEventIn(tx, "device"), socket: await teamsEventIn(tx, "socket") }));
		const answeredOf = (event: TeamsEvent) => event.projects[projectId]?.answered;
		// A script on the socket is sent the Mac's tree with the part left out, never a property, not even an empty one.
		const noPart = (shown: { mac: TeamsEvent; socket: TeamsEvent }, why: string) => {
			for (const row of Object.values(shown.socket.projects)) assert.ok(!Object.hasOwn(row, "answered"), `${why}: the socket's row has no answered`);
			const withoutPart = structuredClone(shown.mac);
			for (const row of Object.values(withoutPart.projects)) delete row.answered;
			assert.deepEqual(shown.socket, withoutPart, `${why}: the socket's event is the Mac's without it`);
		};
		const unwire = wireTeamsPartIn("answered", leadAnsweredPart(maskForDevice));
		try {
			await commit(async (tx) => { delete (await needsIn(tx)).leadReceipts; });
			await run([960]);
			const parts = async () => { const { mac, device, socket } = await events(); noPart({ mac, socket }, "parts"); return { mac: answeredOf(mac), device: answeredOf(device) }; };
			assert.deepEqual(await parts(), { mac: [], device: [] }, "nothing answered yet");

			// A synthetic key across the cut: masked whole for the device, then cut; the Mac's stored words, cut.
			const key = `ghp_${"A".repeat(36)}`;
			const words = `${"a".repeat(1_990)} ${key} done`;
			const id = await ask();
			const site = Object.freeze({ conversationId: web, task: 400 as TaskId, callId: "event", context: ctx }) as unknown as TeamWriteSite;
			const answer = () => teamAnswerAction({} as TeamCaller, { action: "answer", need: id, text: words } as never, site);
			const status = { text: `Answered ${id} for the person. Sub-chat ${worker} is told it was you, not the person; the person sees it in the card's history.` };
			assert.deepEqual(await answer(), status);
			const [receipt] = (await receipts()).filter(({ row }) => row.need === id);
			assert.deepEqual(receipt?.whole, { answer: words }, "the whole words are kept privately");
			const row = { need: id, kind: "question", question: "Merge now?", askedBy: "Forge", lead, team, confirmedName: "Renamed", at: receipt!.row.at };
			const shown = await events();
			noPart(shown, "answered once");
			assert.ok(Object.keys(shown.socket.projects).includes(projectId), "the socket still has the project's row");
			assert.deepEqual(answeredOf(shown.mac), [{ ...row, answer: `${"a".repeat(1_990)} ghp_AAAA…` }]);
			assert.deepEqual(answeredOf(shown.device), [{ ...row, answer: `${"a".repeat(1_990)} [key hid…` }]);
			const deviceLine = JSON.stringify(answeredOf(shown.device));
			assert.doesNotMatch(deviceLine, /ghp_/);
			assert.equal(maskForDevice(deviceLine), deviceLine, "the transport's own mask changes nothing");
			for (const [viewer, event] of Object.entries(shown)) {
				const line = JSON.stringify(event);
				for (const kept of ['"refs"', '"whole"', '"asker"', '"answerer"', '"status"', '"relay"', '"submissionId"', key, words]) {
					assert.ok(!line.includes(kept), `${viewer}: nothing stored privately is sent (${kept.slice(0, 20)})`);
				}
				assert.doesNotMatch(line, /\b960\b/, `${viewer}: not the asking run`);
			}

			// Replay: the same call answers the same and adds no row to either.
			assert.deepEqual(await answer(), status);
			assert.deepEqual(await events(), shown, "replay adds no row");
			assert.equal((await receipts()).filter(({ row }) => row.need === id).length, 1);

			// Hidden: an asker put away leaves both; a team the device's own tree leaves out (a row it cannot read) leaves the
			// device's alone, since the part is read after each recipient's projection.
			const library = async (tx: Tx) => (await tx.doc(Library)).conversations;
			await commit(async (tx) => { (await library(tx))[worker]!.archivedAt = 1; });
			assert.deepEqual(await parts(), { mac: [], device: [] }, "an asker put away");
			await commit(async (tx) => { delete (await library(tx))[worker]!.archivedAt; });
			assert.deepEqual(await events(), shown);
			await changeTree(({ teams }) => { teams[team]!.madeBy = { kind: "unreadable" } as never; });
			const partial = await events();
			noPart(partial, "a team the device is not sent");
			assert.ok(partial.mac.projects[projectId]!.teams.some((one) => one.id === team));
			assert.ok(!partial.device.projects[projectId]!.teams.some((one) => one.id === team));
			assert.deepEqual(answeredOf(partial.mac), answeredOf(shown.mac));
			assert.deepEqual(answeredOf(partial.device), [], "a team the device is not sent");
			await changeTree(({ teams }) => { teams[team]!.madeBy = { kind: "person" }; });
			assert.deepEqual(await events(), shown);

			// The preview off: nothing of teams, so no part, for either.
			await commit(async (tx) => { (await tx.doc(Teams)).preview!.on = false; });
			const off = { event: "teams", preview: false, projects: {} };
			assert.deepEqual(await events(), { mac: off, device: off, socket: off });
			await preview();
			assert.deepEqual(await parts(), { mac: answeredOf(shown.mac), device: answeredOf(shown.device) });
		} finally {
			unwire();
		}
		const after = await events();
		assert.deepEqual([answeredOf(after.mac), answeredOf(after.device), answeredOf(after.socket)], [undefined, undefined, undefined], "unwired again");
		noPart(after, "unwired");
	});

	// What a wake-up runtime hook reads at cutover to keep the part fresh as time passes; nothing calls it here but the test.
	await t.test("the dormant refresh: the Mac's history digest and the next time either client's may change, reading only", async () => {
		await commit(async (tx) => { delete (await needsIn(tx)).leadReceipts; });
		await run([970]);
		const DAY = 86_400_000;
		const stores = async () => JSON.stringify(await Promise.all([Needs, Teams, Projects, Library, Agents, Wakes, LeadWakes].map((doc) => read().snapshot(doc as never, ctx))));
		const refresh = async (now: number) => {
			const before = await stores();
			const result = await commit((tx) => leadAnswerRefreshIn(tx, now));
			assert.equal(await stores(), before, "the refresh changes nothing");
			assert.ok(Object.keys(result).every((key) => key === "digest" || key === "next"), "no other field");
			if (result.digest !== undefined) assert.match(result.digest, /^[0-9a-f]{64}$/);
			if (result.next !== undefined) assert.ok(Number.isSafeInteger(result.next) && result.next > now, "strictly after now");
			return result;
		};
		const rowsOf = (viewer: "mac" | "device", now: number) => commit(async (tx) =>
			leadAnsweredPart(maskForDevice, () => now)(tx, viewer, projectId, (await teamsEventIn(tx, viewer, false)).projects[projectId]!));
		const digestOf = async (now: number) => {
			const rows = await rowsOf("mac", now);
			return rows.length === 0 ? undefined : createHash("sha256").update(JSON.stringify(["pi2.answered.mac", [[projectId, rows]]]), "utf8").digest("hex");
		};
		// Copies of the one receipt the real claim below writes.
		const addReceipts = (make: (receipt: NonNullable<NeedsDoc["leadReceipts"]>[string]) => Record<string, unknown>) => commit(async (tx) => {
			const doc = await needsIn(tx);
			Object.assign(doc.leadReceipts!, make(Object.values(doc.leadReceipts!).find(({ row }) => row.need === id)!));
		});
		const dropReceipts = (keep: (key: string) => boolean) => commit(async (tx) => {
			const doc = await needsIn(tx);
			for (const key of Object.keys(doc.leadReceipts!)) if (!keep(key)) delete doc.leadReceipts![key];
		});

		// No history, or the preview off: nothing to show and nothing to wake for.
		const now0 = Date.now();
		assert.deepEqual(await refresh(now0), {}, "no history");

		const key = `ghp_${"Q".repeat(36)}`;
		const id = await ask();
		const status = await take(id, "refresh", { text: `Later ${key}` });
		const at = (await receipts())[0]!.row.at, edge = at + 7 * DAY + 1;
		const first = await refresh(at);
		assert.deepEqual(first, { digest: await digestOf(at), next: edge }, "the Mac's rows by project; the millisecond the row leaves the 7 days");
		assert.equal((await rowsOf("mac", at)).length, 1);
		for (const kept of [id, "Later", key, "Merge now?", "Forge", projectId, lead]) assert.ok(!JSON.stringify(first).includes(kept), `opaque: ${kept}`);

		// Equal projections, equal digests: replay, time passing within the window, a name the row does not carry.
		assert.equal(await take(id, "refresh", unread), status);
		assert.deepEqual(await refresh(at), first, "replay changes nothing");
		assert.deepEqual(await refresh(at + 5), first, "time alone, inside the window");
		await commit(async (tx) => { (await tx.doc(Agents)).agents[lead]!.name = "Renamed lead"; });
		assert.deepEqual(await refresh(edge - 1), first, "the last millisecond of the 7 days, and a name not in the row");
		await commit(async (tx) => { (await tx.doc(Agents)).agents[lead]!.name = lead; });
		assert.deepEqual(await refresh(edge), {}, "aged out: no digest, and nothing left to wait for");
		assert.deepEqual(await rowsOf("mac", edge), [], "as the reader has it");

		// Hidden or out of the tree: no change of the digest. A receipt the Mac does not show still counts for `next`; one
		// of a project the Mac's tree does not have, or with a time that is not one, never does.
		await addReceipts((receipt) => ({
			foreign: { ...receipt, refs: { ...receipt.refs, projectId: "foreign" }, row: { ...receipt.row, need: "n800", at: at + 1 } },
			null: { ...receipt, row: { ...receipt.row, need: "n801", at: null } },
			text: { ...receipt, row: { ...receipt.row, need: "n802", at: "soon" } },
		}));
		assert.deepEqual(await refresh(at), first, "another project's receipt and invalid times");
		// A time JavaScript would compare as a number but that is not one (15.4: `at` is a number), a string or an array
		// holding it, is no time: never shown to either client, never timed, and never counted against the 100 newest,
		// even when there are more than 100 of them, all newer than the one valid row and inside its window.
		await addReceipts((receipt) => Object.fromEntries(Array.from({ length: 101 }, (_, i) => [
			[`string-${i}`, { ...receipt, row: { ...receipt.row, need: `n${1_100 + i}`, at: String(at + 2 + i) } }],
			[`array-${i}`, { ...receipt, row: { ...receipt.row, need: `n${1_300 + i}`, at: [at + 2 + i] } }],
		]).flat()));
		const damaged = await commit(async (tx) => Object.values((await needsIn(tx)).leadReceipts!).filter(({ row }) => typeof row.at !== "number").length);
		assert.equal(damaged, 204, "stored as written, with the null and text above");
		for (const t of [at, at + 2, at + 200]) {
			for (const viewer of ["mac", "device"] as const) assert.deepEqual((await rowsOf(viewer, t)).map(({ need }) => need), [id], `only the valid row (${viewer}, ${t - at})`);
			assert.deepEqual(await refresh(t), first, `no digest change and no timer from them (${t - at})`);
		}
		assert.deepEqual(await rowsOf("mac", edge - 1), await rowsOf("mac", at), "the inclusive 7 days still hold");
		assert.deepEqual(await refresh(edge), {}, "and the valid row still leaves at its edge, with nothing left to wait for");
		await dropReceipts((key) => !key.startsWith("string-") && !key.startsWith("array-"));
		await addReceipts((receipt) => ({ unseen: { ...receipt, refs: { ...receipt.refs, asker: -1 }, row: { ...receipt.row, need: "n803", at: at + 3 } } }));
		assert.deepEqual(await refresh(at), { digest: first.digest, next: at + 3 }, "an unseen receipt changes no digest, but may come due");
		assert.deepEqual(await refresh(at + 3), { digest: first.digest, next: edge }, "due and still unseen");
		await dropReceipts((key) => key !== "unseen");

		// A receipt dated after now comes due at its own time, and then counts for the Mac's rows and its own edge.
		await addReceipts((receipt) => ({ future: { ...receipt, row: { ...receipt.row, need: "n804", at: at + 1_000 } } }));
		assert.deepEqual(await refresh(at), { ...first, next: at + 1_000 }, "not shown before it is due");
		const due = await refresh(at + 1_000);
		assert.deepEqual(due, { digest: await digestOf(at + 1_000), next: edge });
		assert.notEqual(due.digest, first.digest);
		assert.deepEqual((await rowsOf("mac", at + 1_000)).map(({ need }) => need), ["n804", id]);
		assert.deepEqual(await refresh(edge), { digest: await digestOf(edge), next: at + 1_000 + 7 * DAY + 1 }, "the older row leaves first");
		assert.deepEqual((await rowsOf("mac", edge)).map(({ need }) => need), ["n804"]);

		// No loop: each next is strictly later, and they run out.
		let now = at - 1, steps = 0;
		const seen: number[] = [];
		for (let result = await refresh(now); result.next !== undefined; result = await refresh(now)) {
			seen.push(now = result.next);
			assert.ok(++steps <= 10, "a bounded walk");
		}
		assert.deepEqual(seen, [at, at + 1_000, edge, at + 1_000 + 7 * DAY + 1]);
		await dropReceipts((key) => key !== "future");

		// The Mac's history alone makes the digest: a row a device is not shown changes nothing of it, and a device's window,
		// cut after its own visibility, reaching older than the Mac's 100 still gives the time it changes.
		await addReceipts((receipt) => Object.fromEntries(Array.from({ length: 100 }, (_, i) =>
			[`mac-${i}`, { ...receipt, row: { ...receipt.row, need: `n${900 + i}`, team: otherTeam, at: at + 10 + i } }])));
		await changeTree(({ teams }) => { teams[otherTeam]!.madeBy = { kind: "unreadable" } as never; });
		try {
			const macOnly = await rowsOf("mac", at + 200);
			assert.deepEqual(macOnly.map(({ need }) => need), Array.from({ length: 100 }, (_, i) => `n${999 - i}`), "the Mac's 100 newest leave out the oldest");
			assert.deepEqual((await rowsOf("device", at + 200)).map(({ need }) => need), [id], "the device's window reaches it");
			const window = await refresh(at + 200);
			assert.deepEqual(window, { digest: await digestOf(at + 200), next: edge }, "the device's older row sets next");
			const after = await refresh(edge);
			assert.deepEqual((await rowsOf("device", edge)), [], "the device's history changed");
			assert.deepEqual(after, { digest: window.digest, next: at + 10 + 7 * DAY + 1 }, "and the Mac's did not");
			await changeTree(({ teams }) => { teams[otherTeam]!.madeBy = { kind: "person" }; });
			assert.deepEqual(await refresh(at + 200), window, "seen by the device too: the Mac's digest is the same");
		} finally {
			await changeTree(({ teams }) => { teams[otherTeam]!.madeBy = { kind: "person" }; });
		}

		// Hidden from both, the digest goes, and next stays bounded by the receipts.
		await commit(async (tx) => { (await tx.doc(Library)).conversations[worker]!.archivedAt = 1; });
		assert.deepEqual(await refresh(at + 200), { next: edge }, "an asker put away");
		await commit(async (tx) => { delete (await tx.doc(Library)).conversations[worker]!.archivedAt; });

		// The preview off: nothing, whatever is stored.
		await commit(async (tx) => { (await tx.doc(Teams)).preview!.on = false; });
		assert.deepEqual(await refresh(at + 200), {}, "the preview off");
		await preview();

		// It never reads the event's parts, its own included, and wires nothing: the part stays off and can be wired.
		const unwire = wireTeamsPartIn("answered", () => assert.fail("the refresh read the event's parts"));
		try {
			assert.equal((await refresh(at + 200)).digest, (await refresh(at + 200)).digest);
			assert.ok((await refresh(at + 200)).digest);
		} finally {
			unwire();
		}
		const event = await commit((tx) => teamsEventIn(tx, "mac"));
		assert.ok(!Object.hasOwn(event.projects[projectId]!, "answered"), "no part is active");
		await commit(async (tx) => { delete (await needsIn(tx)).leadReceipts; });
	});

	// Needs' own maintenance (#1383 P5f3d10b): the words kept beside a cut row go once it leaves the 7 days, as Needs
	// starts, as pi2.needs changes and at one unref'd timer, the preview off too; nothing else changes, nothing is sent,
	// and with no such words nothing is written or timed. Stopped, ended or replaced by a restart, nothing earlier acts.
	await t.test("the live expiry of leads' words: at startup, on a change and at its one timer, then stopped", async (t) => {
		await commit(async (tx) => { delete (await needsIn(tx)).leadReceipts; });
		await run([985]);
		const DAY = 86_400_000, HOUR = 3_600_000;
		const realNow = Date.now.bind(Date);
		let shift = 0;
		t.mock.method(Date, "now", () => realNow() + shift);
		// needs.ts's timers, told apart by where they are set; the harness's and the test's own go through untouched.
		const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
		type Timer = { ms: number; fire: () => void; timer: ReturnType<typeof setTimeout>; done: boolean };
		const timers: Timer[] = [];
		t.mock.method(globalThis, "setTimeout", ((fn: () => void, ms: number, ...rest: unknown[]) => {
			if (!/\bat armLeadWordsExpiry \(/.test(new Error().stack ?? "")) return realSet(fn, ms, ...rest);
			const entry = { ms, done: false } as Timer;
			entry.fire = () => { entry.done = true; fn(); };
			entry.timer = realSet(entry.fire, ms);
			timers.push(entry);
			return entry.timer;
		}) as typeof setTimeout);
		t.mock.method(globalThis, "clearTimeout", ((timer: ReturnType<typeof setTimeout>) => {
			for (const entry of timers) if (entry.timer === timer) entry.done = true;
			realClear(timer);
		}) as typeof clearTimeout);
		const armed = () => timers.filter(({ done }) => !done);
		const fire = (entry: Timer) => { realClear(entry.timer); entry.fire(); };
		const stored = async () => structuredClone((await read().snapshot(Needs, ctx)) as unknown as NeedsDoc);
		const without = (doc: NeedsDoc, keys: string[]) => {
			const expected = structuredClone(doc);
			for (const key of keys) delete expected.leadReceipts![key]!.whole;
			return expected;
		};
		let written: string[] = [], observation: { detach(): void } | undefined;
		const observe = () => {
			written = [];
			observation = read().observeCommits({ advance: ({ changes }) => {
				for (const change of changes) if (change.type === "document" || change.type === "document.copy") written.push(change.record.kind);
			}, end() {} });
		};
		// Commits run in order: one queued behind any the expiry began has seen it end.
		const drain = () => commit(async () => {});

		// Real claims, one cut and one not, and copies of the cut one: past the 7 days, due in an hour, and dated ahead.
		const long = `${"l".repeat(1_990)} ghp_${"L".repeat(36)} done`;
		const cut = await ask(), uncut = await ask();
		const cutStatus = await take(cut, "live-cut", { text: long }), uncutStatus = await take(uncut, "live-uncut");
		const real = (await stored()).leadReceipts!;
		const cutKey = Object.keys(real).find((key) => real[key]!.row.need === cut)!;
		const copy = (need: string, at: number, whole: object) => ({ ...structuredClone(real[cutKey]!), row: { ...real[cutKey]!.row, need, at }, whole });
		const now = Date.now();
		await commit(async (tx) => {
			const doc = await needsIn(tx);
			doc.leadReceipts = { ...doc.leadReceipts, old: copy("n990", now - 8 * DAY, { answer: long }),
				soon: copy("n991", now - 7 * DAY + HOUR, { askedBy: "F".repeat(120) }), ahead: copy("n992", now + 3 * DAY, { answer: long }) };
			(await tx.doc(Teams)).preview!.on = false;
		});
		assert.deepEqual(armed(), [], "stopped at boot: nothing timed");
		const before = await stored();

		// At startup, the preview off: the old words go in one write of pi2.needs alone; the hour's are timed, unref'd.
		await restart();
		observe();
		sent.length = logged.length = 0;
		await boot(true);
		// Written, read back and timed again.
		const settled = (what: string, writes: number) => until(what, () => written.length === writes && readingNeeds === 0 && armed().length === 1);
		await settled("the startup's expiry", 1);
		await drain();
		assert.deepEqual(written, ["pi2.needs"]);
		assert.deepEqual(await stored(), without(before, ["old"]), "those words alone");
		const [hour] = armed();
		assert.ok(hour!.ms <= HOUR && hour!.ms > HOUR - 60_000, `about an hour (${hour!.ms})`);
		assert.equal(hour!.timer.hasRef(), false, "unref'd");
		assert.ok(sent.every((message) => !/leadReceipts|whole|ghp_/.test(JSON.stringify(message))), "nothing of them is sent");
		const sentAfterStart = sent.length;

		// A change of pi2.needs that keeps due words is followed in a commit of its own, and one due in two hours is timed
		// after the hour's; the timer is set again, still one.
		const twoAt = Date.now() - 7 * DAY + 2 * HOUR, twoDue = Math.floor(twoAt + 7 * DAY) + 1;
		await commit(async (tx) => {
			const receipts = (await needsIn(tx)).leadReceipts!;
			receipts.later = copy("n993", Date.now() - 9 * DAY, { answer: long });
			receipts.two = copy("n995", twoAt, { answer: long });
		});
		await settled("the change's expiry", 3);
		assert.deepEqual(written, ["pi2.needs", "pi2.needs", "pi2.needs"]);
		const changed = await stored();
		assert.deepEqual([changed.leadReceipts!.later!.whole, changed.leadReceipts!.two!.whole], [undefined, { answer: long }]);
		assert.deepEqual(changed, without({ ...structuredClone(before), leadReceipts: { ...before.leadReceipts, later: changed.leadReceipts!.later!, two: changed.leadReceipts!.two! } }, ["old"]));
		const [replaced] = armed();
		assert.notEqual(replaced, hour, "set again");
		assert.ok(replaced!.ms <= HOUR, "still the hour's");

		// At the timer, an hour on, its read-back failing: the commit looks with its own clock, and the time it found for
		// the two hours' words is kept, exactly, not lost with the read.
		shift += HOUR;
		failNeedsRead = true;
		const firedAt = Date.now();
		fire(replaced!);
		await settled("the timer's expiry, its read-back failing", 4);
		const timedAt = Date.now();
		assert.equal(failNeedsRead, false, "the read-back was made, and failed");
		assert.deepEqual(logged, [["could not read Needs you again:", "read failed"]]);
		const afterHour = await stored();
		assert.deepEqual(afterHour, without(changed, ["soon"]));
		const [two] = armed();
		assert.ok(two!.ms >= twoDue - timedAt && two!.ms <= twoDue - firedAt, `the commit's own next time (${two!.ms})`);
		assert.equal(two!.timer.hasRef(), false);

		// That timer, an hour later again: read back this time, so timed from the store, capped at a day.
		shift += HOUR;
		fire(two!);
		await settled("the two hours' expiry", 5);
		assert.deepEqual(await stored(), without(afterHour, ["two"]));
		const [day] = armed();
		assert.equal(day!.ms, DAY, "the cut row's 7 days, capped at a day");
		assert.equal(day!.timer.hasRef(), false);
		// A timer replaced does nothing; the capped one, with nothing due, looks and writes nothing.
		fire(hour!);
		fire(day!);
		await drain();
		await until("set again", () => armed().length === 1);
		assert.equal(written.length, 5, "nothing due, nothing written");
		assert.equal(armed()[0]!.ms, DAY);
		assert.equal(sent.length, sentAfterStart, "no needs event for what is not in it");
		assert.equal(logged.length, 1, "and nothing more logged");

		// Stopped: no timer, a timer it had does nothing, and a change of pi2.needs is no longer followed.
		const last = armed()[0]!;
		await booted.stopping!();
		assert.deepEqual(armed(), []);
		last.fire();
		const marker = await commit(async (tx) => {
			(await needsIn(tx)).leadReceipts!.stopped = copy("n994", Date.now() - 9 * DAY, { answer: long });
			return (await putNeed(tx, { kind: "question", projectId, conversationId: top, callId: null, question: "Marker" })).id;
		});
		await until("read again", () => needItems().some(({ id }) => id === marker));
		await drain();
		assert.equal(written.length, 6, "the change alone");
		assert.deepEqual(armed(), []);
		await commit((tx) => withdrawNeed(tx, marker).then(() => undefined));

		// A restart: what was due goes as Needs starts again. With no words left, nothing is written and nothing timed.
		observation?.detach();
		await restart();
		observe();
		await boot(true);
		await settled("the restart's expiry", 1);
		await drain();
		assert.equal((await stored()).leadReceipts!.stopped!.whole, undefined);
		await commit(async (tx) => { for (const receipt of Object.values((await needsIn(tx)).leadReceipts!)) if (receipt.row.need !== cut) receipt.whole = {}; else delete receipt.whole; });
		await until("nothing timed", () => armed().length === 0);
		observation?.detach();
		await restart();
		observe();
		await boot(true);
		await drain();
		assert.deepEqual([written, armed()], [[], []], "no words: no write and no timer");

		// Replay as it was, the preview on again; then each boot stops it once more.
		await preview();
		assert.equal(await take(cut, "live-cut", unread), cutStatus);
		assert.equal(await take(uncut, "live-uncut", unread), uncutStatus);
		observation?.detach();
		await booted.stopping!();
		await commit(async (tx) => { delete (await needsIn(tx)).leadReceipts; });
		// Through every boot of this test so far, Needs' own observer advanced and read or committed nothing as it did.
		assert.ok(needsAdvances > 0);
		assert.deepEqual(duringAdvance, []);
	});

	// `expireLeadWords` alone, called in the test's own commits; Needs' own maintenance, tried live above, is stopped here.
	await t.test("the dormant expiry of the words a device's copy is cut from: only once no reader shows the row", async () => {
		await commit(async (tx) => { delete (await needsIn(tx)).leadReceipts; });
		await run([980]);
		const DAY = 86_400_000;
		type Receipt = NonNullable<NeedsDoc["leadReceipts"]>[string];
		const stored = async () => structuredClone((await read().snapshot(Needs, ctx)) as unknown as NeedsDoc);
		const without = (doc: NeedsDoc, keys: string[]) => {
			const expected = structuredClone(doc);
			for (const key of keys) delete expected.leadReceipts![key]!.whole;
			return expected;
		};
		// The documents each commit stores, as the real store publishes them.
		const written: string[] = [];
		const observation = read().observeCommits({
			advance: ({ changes }) => { for (const change of changes) if (change.type === "document" || change.type === "document.copy") written.push(change.record.kind); },
			end() {},
		});
		const expire = async (now: number) => {
			const before = await stored();
			written.length = 0;
			const result = await commit(async (tx) => expireLeadWords(await needsIn(tx), now));
			assert.deepEqual(written, result.changed ? ["pi2.needs"] : [], result.changed ? "pi2.needs alone is stored" : "nothing is stored when nothing is due");
			const after = await stored();
			if (!result.changed) assert.deepEqual(after, before);
			if (result.next !== undefined) assert.ok(Number.isSafeInteger(result.next) && result.next > now, "strictly after now");
			return { result, before, after };
		};
		try {
			assert.deepEqual((await expire(Date.now())).result, { changed: false }, "no receipts");
			// Two real claims: one whose answer was cut, so its receipt keeps the words, and one with nothing cut.
			const key = `ghp_${"E".repeat(36)}`;
			const long = `${"e".repeat(1_990)} ${key} done`;
			const cut = await ask();
			const cutStatus = await take(cut, "expiry-cut", { text: long });
			const uncut = await ask();
			const uncutStatus = await take(uncut, "expiry-uncut", { text: "Later" });
			const real = (await stored()).leadReceipts!;
			const keyOf = (need: string) => Object.keys(real).find((key) => real[key]!.row.need === need)!;
			const cutKey = keyOf(cut), uncutKey = keyOf(uncut);
			assert.deepEqual([real[cutKey]!.whole, real[uncutKey]!.whole], [{ answer: long }, {}], "words kept only where they were cut");
			const at = real[cutKey]!.row.at, later = real[uncutKey]!.row.at;
			assert.ok(Number.isSafeInteger(at) && later >= at);

			// At `at`, copies of the cut receipt: past the 7 days or with no time, words go; at the edge, after `at`, or with
			// none to keep (`{}`, or no `whole`), they stay. Every other field of every receipt stays as it was.
			const copy = (need: string, time: unknown, whole?: Receipt["whole"]): Receipt => {
				const { whole: _whole, ...rest } = structuredClone(real[cutKey]!);
				return { ...rest, row: { ...rest.row, need, at: time as number }, ...(whole === undefined ? {} : { whole }) };
			};
			const askedBy = "F".repeat(120);
			const fixtures: Record<string, Receipt> = {
				old: copy("n900", at - 7 * DAY - 1, { answer: long }),
				oldHalf: copy("n901", at - 7 * DAY - 0.5, { askedBy }),
				oldEmpty: copy("n902", at - 8 * DAY, {}),
				oldAbsent: copy("n903", at - 8 * DAY),
				edge: copy("n904", at - 7 * DAY, { answer: long, askedBy }),
				future: copy("n905", at + 1_000, { answer: long }),
				none: copy("n906", null, { answer: long }),
				text: copy("n907", String(at), { askedBy }),
				array: copy("n908", [at], { answer: long, askedBy }),
				noneEmpty: copy("n909", null, {}),
			};
			await commit(async (tx) => { Object.assign((await needsIn(tx)).leadReceipts!, structuredClone(fixtures)); });
			assert.deepEqual((await expire(Number.NaN)).result, { changed: false }, "no time given, nothing taken");
			const first = await expire(at);
			assert.deepEqual(first.result, { changed: true, next: at + 1 }, "next: the first whole millisecond after the edge's 7 days");
			assert.deepEqual(first.after, without(first.before, ["old", "oldHalf", "none", "text", "array"]), "those words alone");
			assert.deepEqual((await expire(at)).result, { changed: false, next: at + 1 }, "again: nothing due, nothing stored");
			const second = await expire(at + 1);
			assert.deepEqual(second.result, { changed: true, next: at + 7 * DAY + 1 }, "the edge's words go the millisecond after it");
			assert.deepEqual(second.after, without(second.before, ["edge"]));
			assert.deepEqual((await expire(at + 1)).result, { changed: false, next: at + 7 * DAY + 1 });
			await commit(async (tx) => {
				const doc = await needsIn(tx);
				for (const name of Object.keys(fixtures)) delete doc.leadReceipts![name];
			});

			// The real receipts as the clock goes on past the cut row's 7 days: its words go, and nothing anyone is shown then
			// or later changes, nor the refresh's digest and next time, nor a replay.
			const T = at + 7 * DAY + 1;
			const rowsOf = (viewer: "mac" | "device", now: number) => commit(async (tx) =>
				leadAnsweredPart(maskForDevice, () => now)(tx, viewer, projectId, (await teamsEventIn(tx, viewer, false)).projects[projectId]!));
			const views = async () => {
				const seen: unknown[] = [];
				for (const now of [T, T + DAY]) seen.push(await commit((tx) => leadAnswerRefreshIn(tx, now)), await rowsOf("mac", now), await rowsOf("device", now));
				return seen;
			};
			const macBack = await rowsOf("mac", later), deviceBack = await rowsOf("device", later);
			assert.deepEqual(deviceBack.map(({ need }) => need), [uncut, cut]);
			assert.equal(deviceBack[1]!.answer, `${"e".repeat(1_990)} [key hid…`, "masked whole, then cut");
			const before = await views();
			const forward = await expire(T);
			assert.deepEqual(forward.result, { changed: true }, "the cut row's words go, and nothing uncut is timed");
			assert.deepEqual(forward.after, without(forward.before, [cutKey]));
			assert.deepEqual(forward.after.leadReceipts![uncutKey]!.whole, {}, "an uncut receipt keeps its empty words");
			assert.deepEqual(await views(), before, "the digest, its next time and both clients' rows, then and a day on");
			assert.equal(await take(cut, "expiry-cut", unread), cutStatus, "replay is unchanged");
			assert.equal(await take(uncut, "expiry-uncut", unread), uncutStatus);
			assert.deepEqual(await stored(), forward.after, "and changes nothing");
			assert.deepEqual((await expire(T + DAY)).result, { changed: false });

			// The clock put back: the Mac's rows are the stored ones, as before; a device's leaves the cut row out, where
			// masking the words as cut would keep a part of the key, and still shows the uncut one.
			assert.deepEqual(await rowsOf("mac", later), macBack, "the Mac's rows as they were");
			assert.equal(macBack[1]!.answer, `${"e".repeat(1_990)} ghp_EEEE…`);
			assert.match(maskForDevice(macBack[1]!.answer), /ghp_E/, "masking after the cut would leak a part");
			const deviceNow = await rowsOf("device", later);
			assert.deepEqual(deviceNow, deviceBack.filter(({ need }) => need !== cut), "the cut row left out, the uncut one as it was");
			assert.doesNotMatch(JSON.stringify(deviceNow), /ghp_|eeee/);
			observation.detach();
			await restart();
			await boot();
			assert.deepEqual(await stored(), forward.after, "as stored, after a reopen");
			assert.equal(await take(cut, "expiry-cut", unread), cutStatus);
		} finally {
			observation.detach();
		}
		await commit(async (tx) => { delete (await needsIn(tx)).leadReceipts; });
	});
}));

// The stand-in harness above keeps what is assigned; SQLite's draft copies it, so the first card must go in with its bucket.
await test("a first registered card is stored in a fresh SQLite store, beside legacy items and origins", () => withWakeStore(async ({ commit, read, restart }) => {
	const ctx = BACKGROUND_CONTEXT;
	const stored = async () => (await read().snapshot(Needs, ctx)) as unknown as NeedsDoc;
	const { root } = await commit(projectIn);
	const legacy = await commit(async (tx) => {
		const row = await putNeed(tx, { projectId, conversationId: root, callId: null, kind: "question", question: "Legacy" });
		(await needsIn(tx)).origins = { [row.id]: { asked: "needs_you" } };
		return row;
	});
	const before = await stored();
	assert.equal(before.registeredItems, undefined, "the store is fresh: no registered bucket yet");
	const cardOf = (label: string) => ({ ...given, projectId, conversationId: root, callId: null, data: { ...data, label } });
	// What it returns is the draft's own, unreadable once its commit has settled.
	const withdraw = (id: string) => commit(async (tx) => JSON.parse(JSON.stringify(await withdrawNeed(tx, id) ?? null)) as unknown);
	const first = await commit((tx) => putNeed(tx, cardOf("First")));
	const unchanged = (doc: NeedsDoc) => {
		assert.deepEqual(doc.items, before.items, "legacy items stay where they were");
		assert.deepEqual(doc.origins, { [legacy.id]: { asked: "needs_you" } }, "the first origin stays");
	};
	const afterFirst = await stored();
	assert.deepEqual(afterFirst.registeredItems, { [first.id]: { ...cardOf("First"), id: first.id } });
	unchanged(afterFirst);
	await restart();
	assert.deepEqual((await stored()).registeredItems, { [first.id]: { ...cardOf("First"), id: first.id } }, "the first card survives a reopen");
	const second = await commit((tx) => putNeed(tx, cardOf("Second")));
	assert.deepEqual(Object.keys((await stored()).registeredItems ?? {}).sort(), [first.id, second.id].sort());
	assert.deepEqual(await withdraw(first.id), { ...cardOf("First"), id: first.id });
	await restart();
	const afterWithdraw = await stored();
	assert.deepEqual(afterWithdraw.registeredItems, { [second.id]: { ...cardOf("Second"), id: second.id } });
	unchanged(afterWithdraw);
	assert.deepEqual(await withdraw(second.id), { ...cardOf("Second"), id: second.id });
	await restart();
	const afterLast = await stored();
	assert.deepEqual(Object.keys(afterLast.registeredItems ?? {}), [], "the last card is withdrawn too");
	unchanged(afterLast);
	assert.equal(await withdraw(second.id), null);
}));

// The proof's copies of a card are taken from SQLite's draft, which the stand-in harness above does not have.
await test("a device's proof on a real SQLite draft: allowed, hidden, withdrawn while prepared", () => withWakeStore(async ({ commit, read }) => {
	const ctx = BACKGROUND_CONTEXT;
	const { root } = await commit(projectIn);
	const library = (await read().snapshot(Library, ctx))!;
	const host = { inbox: new Inbox(), conversations: () => library.conversations, features: [], working: () => false } as unknown as Host;
	const engine = { harness: read, context: () => ctx, library: () => library, agents: () => ({}), broadcast() {}, log() {} } as unknown as Engine;
	await projects(host, engine).start!();
	await needs(host, engine).start!();
	const stored = async (id: string) => ((await read().snapshot(Needs, ctx)) as unknown as NeedsDoc).registeredItems?.[id];
	const putCard = async (label: string) => {
		const row = JSON.parse(JSON.stringify(await commit((tx) => putNeed(tx, { ...given, projectId, conversationId: root, callId: null, data: { ...data, label } }))));
		await until("the card read back", () => registeredNeedItems().some(({ id }) => id === row.id));
		return row;
	};
	const proving = (trace: string[], sees: (card: any) => boolean = () => true): NeedDeviceProof => ({
		device: "proved-device",
		async standingIn() { trace.push("standing"); return undefined; },
		async seesIn(_tx, card) {
			trace.push(`sees:${(card as { data: { label: string } }).data.label}`);
			(card as { data: { label: string } }).data.label = "changed only the copy";
			return sees(card);
		},
	});
	const settled: boolean[] = [];
	const prepareWith = (during?: (id: string) => Promise<unknown>) => onPrepare(TEST_KIND, async (card, _answer, device) => {
		assert.equal(device, "proved-device");
		card.data.label = "changed only the preparer's copy";
		await during?.(card.id);
		return { value: card.id, async settle(committed) { settled.push(committed); } };
	});

	const allowed = await putCard("Allowed");
	const trace: string[] = [];
	prepareWith();
	onAnswer(TEST_KIND, async (_tx, taken, _answer, prepared) => {
		assert.deepEqual(taken, allowed);
		assert.equal(prepared, allowed.id);
		trace.push("handler");
		return undefined;
	});
	assert.deepEqual(await claim(allowed.id, answer, proving(trace)), {});
	assert.deepEqual(trace, ["standing", "sees:Allowed", "standing", "sees:Allowed", "handler"], "each check had a fresh copy");
	assert.deepEqual(settled, [true]);
	assert.equal(await stored(allowed.id), undefined);

	onAnswer(TEST_KIND, async () => assert.fail("no handler without proof"));
	const hidden = await putCard("Hidden");
	prepareWith(async () => assert.fail("nothing is prepared for a hidden card"));
	await assert.rejects(claim(hidden.id, answer, proving([], () => false)), { message: GONE });
	assert.deepEqual(await stored(hidden.id), hidden);

	const withdrawn = await putCard("Withdrawn");
	settled.length = 0;
	prepareWith((id) => commit((tx) => withdrawNeed(tx, id).then(() => undefined)));
	const lateTrace: string[] = [];
	await assert.rejects(claim(withdrawn.id, answer, proving(lateTrace)), { message: GONE });
	assert.deepEqual(lateTrace, ["standing", "sees:Withdrawn", "standing"]);
	assert.deepEqual(settled, [false]);
	assert.equal(await stored(withdrawn.id), undefined);
}));

await test("a worker's flat needs_you keeps its exact asking run privately, in SQLite", () => withWakeStore(async ({ commit, read, restart }) => {
	const ctx = BACKGROUND_CONTEXT;
	const stored = async () => (await read().snapshot(Needs, ctx)) as unknown as NeedsDoc;
	const { root } = await commit(projectIn);
	const worker = await commit(async (tx) => {
		const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
		(await tx.doc(Library)).conversations[id] = meta("Worker", { projectId, agentId: lead, parent: root, subChatTask: 902 });
		return id;
	});
	const run = (conversation: number, inputs: number[] | undefined, taskId = 71) => commit(async (tx) => {
		const live = await tx.doc(LiveDoc, conversation as ConversationId);
		if (inputs === undefined) delete live.run;
		else live.run = { inputs } as never;
		live.tools = inputs === undefined ? [] : [{ taskId }] as never;
	});
	let tool!: NonNullable<ReturnType<typeof needs>["tools"]>[number];
	let broadcasts: unknown[] = [];
	let logged: unknown[] = [];
	const boot = async () => {
		const library = (await read().snapshot(Library, ctx))!;
		const agents = (await read().snapshot(Agents, ctx))!.agents;
		const host = { inbox: new Inbox(), conversations: () => library.conversations, features: [], working: () => false } as unknown as Host;
		const engine = { harness: read, context: () => ctx, library: () => library, agents: () => agents, broadcast(...given: unknown[]) { broadcasts.push(given); }, log(...given: unknown[]) { logged.push(given); } } as unknown as Engine;
		await projects(host, engine).start!();
		const feature = needs(host, engine);
		await feature.start!();
		tool = feature.tools![0]!;
	};
	await boot();
	const ask = async (conversationId: number, callId: string, more: object = {}, taskId = 71) => {
		const result = await tool.execute({ action: "ask", question: "Merge now?", ...more } as never, { conversationId, taskId, callId } as never, ctx);
		assert.equal(result.isError, undefined);
		return (result.details as { need: string }).need;
	};
	await run(worker, [901, 903]); // A run's first input names it, not its later steers or the latest hand-off (902).
	await run(root, [950]);
	const question = await ask(worker, "q");
	const decision = await ask(worker, "d", { choices: ["Now", "Later"] });
	const top = await ask(root, "top");
	const unproved = await ask(worker, "old-task", {}, 70);
	assert.deepEqual((await stored()).origins, { [question]: { submissionId: 901 }, [decision]: { submissionId: 901 } },
		"only the worker's proven asks, the run alone: no Teams provenance, nothing for the orchestrator or a call outside the run");
	assert.equal((await stored()).items[unproved]?.callId, "old-task");
	await restart();
	await boot();
	assert.equal(await ask(worker, "q"), question, "the same call in the same run finds its card after a reopen");
	assert.equal(await ask(root, "top"), top, "a conversation that is not a worker replays by call id as before");
	await run(worker, [904]);
	const again = await ask(worker, "q");
	assert.notEqual(again, question, "a new run reusing a call id asks anew");
	assert.equal(await ask(worker, "q"), again);
	assert.equal(await ask(worker, "old-task", {}, 70), unproved, "an unproved card still replays by its call id");
	assert.deepEqual((await stored()).origins?.[again], { submissionId: 904 });
	assert.deepEqual((await stored()).origins?.[question], { submissionId: 901 }, "the earlier run's card keeps its own run");
	const wire = JSON.stringify([needItems(), broadcasts, logged, await tool.execute({ action: "list" } as never, { conversationId: worker, taskId: 71, callId: "list" } as never, ctx)]);
	assert.doesNotMatch(wire, /origins|submissionId|\b90[14]\b/);
	assert.equal((await tool.execute({ action: "withdraw", id: decision } as never, { conversationId: worker, taskId: 71, callId: "w" } as never, ctx)).isError, undefined);
	onAnswer("question", async () => undefined);
	await claim(question, { kind: "question", text: "Later" });
	await restart();
	assert.deepEqual((await stored()).origins, { [again]: { submissionId: 904 } }, "withdrawn and taken cards leave no run behind");
	await commit((tx) => withdrawNeed(tx, again));
	assert.equal((await stored()).origins, undefined);
}));

await test("post-commit lead answer notices", async (t) => {
	for (const scenario of ["Needs reload fails", "first Wakes notice fails", "same-process replay", "replay after reopening"] as const) {
		await t.test(scenario, async () => withWakeStore(async ({ commit, read, restart, preview }) => {
			const ctx = BACKGROUND_CONTEXT;
			const ids = await commit(projectIn);
			const { current: answerer, other: asker, earlier } = ids;
			await commit(async (tx) => {
				const answering = teamFixture(ids);
				await putTeam(tx, { ...answering, withoutAsking: { ...answering.withoutAsking, answerQuestions: true } });
				await putTeam(tx, { ...otherTeamFixture(ids), above: team });
			});
			await preview();
			const logs: unknown[][] = [], events: unknown[] = [];
			let needsReadToFail = 0, reloadFailures = 0, noticeFailures = 0, wakeReads = 0;
			const privateError = "synthetic private diagnostic";
			let ready!: () => void;
			const boot = async () => {
				const harness = read(), snapshot = harness.snapshot.bind(harness);
				const library = (await snapshot(Library, ctx))!;
				const agents = (await snapshot(Agents, ctx))!.agents;
				const host = { ready: new Promise<void>((resolve) => { ready = resolve; }), inbox: new Inbox(),
					conversations: () => library.conversations, features: [], working: () => false } as unknown as Host;
				const engine = { harness: read, context: () => ctx, library: () => library, agents: () => agents,
					busy: () => false, overBudget: () => undefined,
					broadcast: (event: unknown) => events.push(event), log: (...words: unknown[]) => logs.push(words) } as unknown as Engine;
				await projects(host, engine).start!();
				await needs(host, engine).start!();
				await wakesFeature(host, engine).start!();
				harness.snapshot = ((...args: Parameters<typeof snapshot>) => {
					const [token] = args;
					if (Object.is(token, Needs) && needsReadToFail > 0 && --needsReadToFail === 0) {
						reloadFailures++;
						return Promise.reject(new Error(privateError));
					}
					if (Object.is(token, Wakes)) {
						wakeReads++;
						if (noticeFailures > 0) {
							noticeFailures--;
							return Promise.reject(new Error(privateError));
						}
					}
					return snapshot(...args);
				}) as typeof snapshot;
			};
			await boot();
			const asked = await teamsNeedsYouTool().execute({ action: "ask", question: "Merge now?" } as never,
				{ conversationId: asker, taskId: 71, callId: "ask" } as never, ctx);
			assert.equal(asked.isError, undefined);
			const { need } = asked.details as { need: string };
			const key = `answer:${need}`;
			const callId = "answer";
			const answer = (text = "Later", call = callId, task = 100) => teamAnswerAction(undefined as never, { action: "answer", need, text },
				{ conversationId: answerer, task: task as TaskId, callId: call } as TeamWriteSite);
			const stored = () => commit(async (tx) => {
				const { items, leadReceipts } = await needsIn(tx);
				const { arrived, seen, woken } = await tx.doc(Wakes);
				const value = { card: items[need], receipts: Object.values(leadReceipts ?? {}), arrived, seen, woken };
				return JSON.parse(JSON.stringify(value)) as typeof value;
			});
			const notices = () => events.filter((event) => (event as { event?: string }).event === "wakes");
			const expectNotice = () => assert.ok(notices().some((event) => (event as { items: { key: string }[] }).items.some((item) => item.key === key)),
				"the committed answer reached the Wakes notice");
			const persistent = scenario === "same-process replay" || scenario === "replay after reopening";
			// The observer reads first. Fail the explicit post-commit Needs read, not the observer's read.
			needsReadToFail = scenario === "Needs reload fails" ? 2 : 0;
			noticeFailures = persistent ? 10 : scenario === "first Wakes notice fails" ? 1 : 0;
			const initial = await answer().then((result) => ({ result }), (error: Error) => ({ error }));
			const kept = await stored();
			assert.equal(kept.card, undefined);
			assert.equal(kept.receipts.length, 1);
			const status = { text: kept.receipts[0]!.status };
			assert.deepEqual(kept.arrived[asker]?.map((item) => item.key), [key]);
			assert.equal(reloadFailures, scenario === "Needs reload fails" ? 1 : 0);
			if (persistent) {
				assert.equal(notices().length, 0, "nothing was notified during the outage");
				const failedReads = wakeReads;
				noticeFailures = 0;
				// A receipt does not authorize finding the answer under another conversation's queue.
				await commit(async (tx) => {
					const { arrived } = await tx.doc(Wakes);
					arrived[earlier] = kept.arrived[asker]!;
					delete arrived[asker];
				});
				const moved = await stored();
				assert.deepEqual(await answer("Different"), status);
				assert.equal(wakeReads, failedReads, "no notice for an answer moved off the recorded queue");
				assert.deepEqual(await stored(), moved);
				await commit(async (tx) => {
					const { arrived } = await tx.doc(Wakes);
					arrived[asker] = kept.arrived[asker]!;
					delete arrived[earlier];
				});
				if (scenario === "replay after reopening") {
					await restart();
					await boot();
				}
				await assert.rejects(answer("Different", "other-call"), { message: GONE });
				await assert.rejects(answer("Different", callId, 101), { message: GONE });
				assert.equal(notices().length, 0, "another call or task cannot recover this receipt");
				// In the running process startup has seen no pending wake; only a new notice can trigger placement.
				if (scenario === "same-process replay") ready();
				assert.deepEqual(await answer("Different"), status);
				expectNotice();
				assert.equal(failedReads, 2, "only one retry while notification is failing");
			} else {
				expectNotice();
				assert.equal(wakeReads, scenario === "first Wakes notice fails" ? 2 : 1);
			}
			assert.deepEqual(initial, { result: status }, "post-commit failures do not reject success");
			if (scenario !== "same-process replay") {
				assert.deepEqual(await stored(), kept, "notice and replay do not change the receipt or queue");
				ready();
			}
			await until("the answer's committed wake placement", () => logs.some(([line, id]) => line === "woke conversation" && id === asker), {
				over: () => logs.some(([line]) => line === "Could not deliver a wake." || line === "could not wake conversation") ? "wake placement failed" : undefined,
			});
			assert.doesNotMatch(JSON.stringify(logs), /synthetic private diagnostic/);
			const placed = await stored();
			assert.equal(placed.arrived[asker], undefined);
			assert.equal(placed.woken[asker]?.length, 1);
			assert.deepEqual(placed.seen, kept.seen);
			assert.deepEqual(placed.receipts, kept.receipts);
			await commit((tx) => arriveIn(tx, asker, { key: "answer:other", kind: "answer", ref: "other", label: "Other", ended: "arrived", text: "Other" }));
			const unrelated = await stored(), beforeReplay = wakeReads;
			assert.deepEqual(await answer("Different"), status);
			assert.equal(wakeReads, beforeReplay, "no notice for a consumed answer, even with other work waiting");
			assert.deepEqual(await stored(), unrelated);
		}));
	}
});

// The origin of a card of the nine person-only kinds (15.4) is the engine's own, given only by the card's owner through
// `putTeamNeed`, never read from the card's payload or frame. It is kept privately with a new card, exactly as given or
// as the waiting proposal a plan's item comes from has it, and goes with the card. Nothing sent or shown changes.
await test("a person-only card's private origin, in SQLite: given by its owner alone, kept as put, gone with its card", () => withWakeStore(async ({ commit, read, restart }) => {
	const ctx = BACKGROUND_CONTEXT;
	const stored = async () => (await read().snapshot(Needs, ctx)) as unknown as NeedsDoc;
	const ids = await commit(projectIn);
	await commit(async (tx) => {
		await putTeam(tx, teamFixture(ids));
		await putTeam(tx, otherTeamFixture(ids));
	});
	await commit(async (tx) => { (await tx.doc(Teams)).projects[projectId]!.teams[otherTeam]!.removedAt = 5; });
	// A project agent's id is its name's slug and a UUID: opaque, and here past 200 characters.
	const longLead = `${"long-slug-".repeat(17)}00000000-0000-4000-8000-000000000001`;
	assert.ok(longLead.length > 200);
	const longConversation = await commit(async (tx) => {
		const { agents } = await tx.doc(Agents);
		agents[longLead] = { ...agents[lead]!, id: longLead, name: "Long" };
		const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
		(await tx.doc(Library)).conversations[id] = meta("Long", { projectId, agentId: longLead });
		return id;
	});
	for (const kind of personOnlyKinds) definePersonOnlyKind(kind);
	const sent: unknown[] = [], logged: unknown[] = [];
	const boot = async () => {
		const library = (await read().snapshot(Library, ctx))!;
		const agents = (await read().snapshot(Agents, ctx))!.agents;
		const host = { inbox: new Inbox(), conversations: () => library.conversations, features: [], working: () => false } as unknown as Host;
		const engine = { harness: read, context: () => ctx, library: () => library, agents: () => agents,
			broadcast(...given: unknown[]) { sent.push(given); }, log(...given: unknown[]) { logged.push(given); } } as unknown as Engine;
		await projects(host, engine).start!();
		await needs(host, engine).start!();
	};
	await boot();
	// The frame names the top's conversation, and the payload a proposer of its own: neither is the origin.
	const payload = { label: "Card", internal: "payload", proposer: { team: otherTeam, agentId: "payload-agent", conversationId: ids.other } };
	const card = (kind: string, more: object = {}) => ({ kind, projectId, conversationId: ids.root, callId: null, createdAt: 60, data: payload, ...more }) as never;
	const put = (given: never, origin?: TeamCardOrigin) => commit(async (tx) => JSON.parse(JSON.stringify(await putTeamNeed(tx, given, origin))) as { id: string });
	const fromLead: TeamCardOrigin = { projectId, team, by: { agentId: lead, conversationId: ids.current } };
	const fromPerson: TeamCardOrigin = { projectId, team: projectId, by: { person: true } };

	const led = await put(card("teamLead", { callId: "lead-call" }), fromLead);
	const plain = await put(card("teamLead", { callId: "plain-call" }));
	const removal = await put(card("teamRemoval"), fromPerson);
	let doc = await stored();
	assert.deepEqual(doc.origins, { [led.id]: { card: fromLead }, [removal.id]: { card: fromPerson } },
		"as given, beside a frame and payload that say otherwise; a card put without one has none");
	assert.deepEqual(doc.registeredItems?.[led.id], { ...(card("teamLead", { callId: "lead-call" }) as object), id: led.id }, "the card itself is as given");
	step("an owner's origin is kept privately as given, never taken from the card's frame or payload");

	const refused = { message: "This card's origin is not valid." };
	const { by: _by, ...leadTarget } = fromLead;
	for (const [kind, origin] of [
		["testCard", fromLead], ["question", fromLead],
		["teamLead", { ...fromLead, name: "extra" }], ["teamLead", leadTarget], ["teamLead", null],
		["teamLead", { ...fromLead, by: { agentId: lead, conversationId: ids.current, agentName: "extra" } }],
		["teamLead", { ...fromLead, by: { person: true, agentId: lead, conversationId: ids.current } }],
		["teamLead", { ...fromLead, by: { person: false } }], ["teamLead", { ...fromLead, by: {} }],
		["teamLead", { ...fromLead, projectId: "p-elsewhere" }], ["teamLead", { ...fromLead, team: "" }],
		["teamLead", { ...fromLead, team: "t-unknown" }], ["teamLead", { ...fromLead, team: otherTeam }],
		["teamLead", { ...fromLead, by: { agentId: lead, conversationId: ids.root } }],
		["teamLead", { ...fromLead, by: { agentId: lead, conversationId: 99_999 } }],
		["teamLead", { ...fromLead, by: { agentId: lead, conversationId: String(ids.current) } }],
		["teamLead", { ...fromLead, by: { agentId: lead, conversationId: ids.current + 0.5 } }],
		["teamLead", { proposal: led.id }], ["teamRule", { proposal: led.id }],
		["teamPlanItem", { proposal: led.id, projectId }], ["teamPlanItem", { proposal: "" }],
		// Own keys, by count and name: never a joined key, nor one inherited from a prototype.
		["teamLead", { "projectId\nteam": projectId, by: fromLead.by }],
		["teamLead", Object.assign(Object.create({ team }), { projectId, by: fromLead.by })],
		// A whole long id is still checked against the records: this conversation runs as another agent.
		["teamLead", { ...fromLead, by: { agentId: longLead, conversationId: ids.current } }],
	] as const) {
		const given = kind === "question" ? { kind, projectId, conversationId: ids.root, callId: null, question: "Asked?" } : card(kind);
		await assert.rejects(put(given as never, origin as never), refused, `${kind}: ${JSON.stringify(origin)}`);
	}
	await assert.rejects(commit(async (tx) => {
		await putTeamNeed(tx, card("teamRule"), fromLead);
		throw new Error("rolled back");
	}), { message: "rolled back" });
	assert.deepEqual(await stored(), doc, "a refused or rolled-back put leaves no card, no origin and no id taken");
	step("only the nine kinds take an origin, in its exact form and fitting the records; refused or rolled back, nothing stays");

	assert.deepEqual(await put(card("teamLead", { callId: "lead-call" }), fromPerson), led);
	assert.deepEqual(await put(card("teamLead", { callId: "lead-call" }), { ...fromLead, team: otherTeam }), led);
	assert.deepEqual(await put(card("teamLead", { callId: "plain-call" }), fromLead), plain);
	assert.deepEqual(await stored(), doc, "the call's card is found again as it was: no origin changed or added later");
	await restart();
	await boot();
	assert.deepEqual((await stored()).origins, doc.origins, "kept through a reopen");
	assert.deepEqual(await put(card("teamLead", { callId: "plain-call" }), fromLead), plain, "and still not added after it");
	step("a repeated put returns its card without changing or adding its origin, before and after a reopen");

	const item = await put(card("teamPlanItem", { conversationId: ids.other }), { proposal: led.id });
	const check = await put(card("commandCheck"), { proposal: led.id });
	const fromPlain = await put(card("teamPlanItem"), { proposal: plain.id });
	const fromRemoval = await put(card("workWake"), { proposal: removal.id });
	const fromItem = await put(card("toolCheck"), { proposal: item.id });
	const fromNothing = await put(card("teamPlanItem"), { proposal: "n999" });
	doc = await stored();
	assert.deepEqual(doc.origins?.[item.id], { card: fromLead }, "a plan's item takes its proposal's origin, not its requester's or its frame's");
	assert.deepEqual(doc.origins?.[check.id], { card: fromLead });
	for (const unresolved of [fromPlain, fromRemoval, fromItem, fromNothing]) assert.equal(doc.origins?.[unresolved.id], undefined);
	const fromLong: TeamCardOrigin = { projectId, team, by: { agentId: longLead, conversationId: longConversation } };
	const longLed = await put(card("teamSettings"), fromLong);
	const longItem = await put(card("workWake"), { proposal: longLed.id });
	// A card kept under a key that is not its own id is no waiting proposal, even with that id's origin stored.
	const alias = `${longLed.id}-alias`;
	await commit(async (tx) => {
		const items = (await needsIn(tx)).registeredItems!;
		items[alias] = JSON.parse(JSON.stringify(items[longLed.id]));
	});
	const aliased = await put(card("teamPlanItem"), { proposal: alias });
	await commit(async (tx) => { delete (await needsIn(tx)).registeredItems![alias]; });
	doc = await stored();
	assert.deepEqual(doc.origins?.[longLed.id], { card: fromLong }, "a long proposer's id is kept whole");
	assert.deepEqual(doc.origins?.[longItem.id], { card: fromLong }, "and taken whole by a plan's item");
	assert.equal(doc.origins?.[aliased.id], undefined);
	assert.equal(doc.origins?.[alias], undefined);
	await commit((tx) => withdrawNeed(tx, led.id).then(() => undefined));
	doc = await stored();
	assert.equal(doc.origins?.[led.id], undefined, "a withdrawn card's origin goes with it");
	assert.deepEqual(doc.origins?.[item.id], { card: fromLead }, "an item keeps the origin it took");
	const late = await put(card("teamPlanItem"), { proposal: led.id });
	assert.equal((await stored()).origins?.[late.id], undefined, "a proposal no longer waiting gives none");
	step("a plan's items inherit only a waiting proposal's own origin; else they stay unresolved");

	let keep = true;
	onAnswer("teamRemoval" as never, async (_tx, taken: object) => {
		assert.equal(JSON.stringify(taken).includes(lead), false, "the handler's card carries no origin");
		return keep ? { keep: true } : undefined;
	});
	await claim(removal.id, { kind: "teamRemoval", allow: true } as never);
	assert.deepEqual((await stored()).origins?.[removal.id], { card: fromPerson }, "a kept card keeps its origin");
	keep = false;
	await claim(removal.id, { kind: "teamRemoval", allow: true } as never);
	assert.equal((await stored()).origins?.[removal.id], undefined, "a taken card's origin goes with it");
	await restart();
	await boot();
	const reopened = (await stored()).origins ?? {};
	assert.deepEqual(Object.keys(reopened).sort(), [item.id, check.id, longLed.id, longItem.id].sort());
	assert.deepEqual(reopened[longItem.id], { card: fromLong }, "a derived long id kept whole through a reopen");
	step("a claim takes a card's origin with it, and keeps it on a kept card");

	const twins = await commit(async (tx) => JSON.parse(JSON.stringify([
		await putTeamNeed(tx, card("teamRule", { createdAt: 70 }), fromLead),
		await putTeamNeed(tx, card("teamRule", { createdAt: 70 })),
	])) as { id: string }[]);
	await until("both twins read back", () => twins.every(({ id }) => registeredNeedItems().some((row) => row.id === id)));
	const [withOrigin, without] = twins.map(({ id }) => registeredNeedItems().find((row) => row.id === id)!);
	assert.deepEqual({ ...withOrigin, id: "" }, { ...without, id: "" }, "a card with an origin is sent exactly as one without");
	const wire = JSON.stringify([registeredNeedItems(), needItems(), sent, logged]);
	assert.doesNotMatch(wire, new RegExp(`${lead}|${longLead}|${team}|origins|"card"|"by"|"person"`));
	step("no projection, event or log carries an origin");
}));

// #1383, P5g-1a: with Teams on, the person's one list keeps the engine's framing from the same read, never a projector's,
// and nothing of a card's origin, its data or an undeclared kind.
await test("one list for the person, in SQLite: the same read's framing, by declaration only", () => withWakeStore(async ({ commit, read, preview }) => {
	const ctx = BACKGROUND_CONTEXT;
	const ids = await commit(projectIn);
	await commit((tx) => putTeam(tx, teamFixture(ids)));
	await preview();
	for (const kind of personOnlyKinds) definePersonOnlyKind(kind);
	const library = (await read().snapshot(Library, ctx))!;
	const agents = (await read().snapshot(Agents, ctx))!.agents;
	const host = { inbox: new Inbox(), conversations: () => library.conversations, features: [], working: () => false } as unknown as Host;
	const sent: unknown[] = [];
	const engine = { harness: read, context: () => ctx, library: () => library, agents: () => agents,
		broadcast(...given: unknown[]) { sent.push(given); }, log() {} } as unknown as Engine;
	await projects(host, engine).start!();
	await needs(host, engine).start!();
	const fromLead: TeamCardOrigin = { projectId, team, by: { agentId: lead, conversationId: ids.current } };
	const put = (kind: string, conversationId: number, origin?: TeamCardOrigin) => commit(async (tx) => JSON.parse(JSON.stringify(
		await putTeamNeed(tx, { kind, projectId, conversationId, callId: null, createdAt: 60, data: { label: "Card", internal: "INTERNAL WORDS" } } as never, origin))) as { id: string });
	const below = await put("teamRule", ids.current, fromLead);
	const atTop = await put("teamRemoval", ids.root);
	const asked = await commit(async (tx) => (await putNeed(tx, { kind: "question", projectId, conversationId: ids.current, callId: null, createdAt: 50, question: "Asked below?" })).id);
	await until("cards read back", () => registeredNeedItems().length === 2 && needItems().some(({ id }) => id === asked));

	const { items, registered } = await teamsNeedItems();
	const framed = { team, line: team, watcher: false };
	assert.deepEqual(items.find(({ id }) => id === asked)?.askedIn, framed);
	assert.equal(JSON.stringify(await humanNeedItems([])), JSON.stringify(items), "nothing declared: the framed built-ins, exactly");
	const declared = [{ kind: "teamRule", fields: ["label"] }];
	// A person-only kind also needs its owner's reading of the card's revision (P5g-1b): declared fields alone show nothing.
	assert.equal(JSON.stringify(await humanNeedItems(declared)), JSON.stringify(items), "no owner's revision, no person-only card");
	const revisions = [{ kind: "teamRule", revisionIn: () => 4 }];
	const shown = await humanNeedItems(declared, undefined, revisions);
	const rule = shown.find(({ id }) => id === below.id) as Record<string, unknown> | undefined;
	const bucket = registered.find(({ id }) => id === below.id) as Record<string, unknown> | undefined;
	assert.deepEqual(rule?.askedIn, framed, "the engine's framing, not the projector's");
	assert.deepEqual(rule, { ...Object.fromEntries(Object.entries(bucket!).filter(([key]) => key !== "label" && key !== "kind")), kind: "teamRule", revision: 4, label: "Card" });
	assert.equal(shown.some(({ id }) => id === atTop.id), false, "an undeclared kind is left out");
	assert.deepEqual(shown.map(({ id }) => id), [...items.map(({ id }) => id), below.id], "in order, oldest first");
	assert.equal(JSON.stringify(await humanNeedItems(declared, projectId, revisions)), JSON.stringify(shown));
	assert.deepEqual(await humanNeedItems(declared, "p-elsewhere", revisions), []);
	const wire = JSON.stringify([shown, sent]);
	assert.doesNotMatch(wire, /INTERNAL WORDS|payload-|Payload|origins|"card"|"by"|"person"/);
	assert.ok(!JSON.stringify(sent).includes(below.id), "the event still sends no registered card");
	step("with Teams on, the person's list keeps the same read's framing, by declaration only, with no origin or data");
}));

// #1383: a card its kind's projection refuses (a damaged author, say) is left out of the registered bucket on its own, as
// the person's list leaves it out: the built-ins framed beside it and every other card are listed exactly as before, and
// nothing of the refused card or the projector's words is. The edit is read back by a question put in its own commit.
await test("a card its projection refuses is left out alone; the built-ins and the other cards stand, in SQLite", () => withWakeStore(async ({ commit, read }) => {
	const ctx = BACKGROUND_CONTEXT;
	const ids = await commit(projectIn);
	const library = (await read().snapshot(Library, ctx))!;
	const agents = (await read().snapshot(Agents, ctx))!.agents;
	const host = { inbox: new Inbox(), conversations: () => library.conversations, features: [], working: () => false } as unknown as Host;
	const engine = { harness: read, context: () => ctx, library: () => library, agents: () => agents, broadcast() {}, log() {} } as unknown as Engine;
	await projects(host, engine).start!();
	await needs(host, engine).start!();
	const putCard = (tx: Tx, label: string) => putNeed(tx, { kind: TEST_KIND, projectId, conversationId: ids.current, callId: null, createdAt: 60, data: { label, internal: "INTERNAL WORDS" } });
	const ask = (tx: Tx, question: string) => putNeed(tx, { kind: "question", projectId, conversationId: ids.current, callId: null, createdAt: 50, question });
	const kept = await commit(async (tx) => (await putCard(tx, "Card")).id);
	const asked = await commit(async (tx) => (await ask(tx, "Asked first?")).id);
	await until("cards read back", () => registeredNeedItems().length === 1 && needItems().some(({ id }) => id === asked));
	const declared = [{ kind: TEST_KIND, fields: ["label"] }];
	const lists = async () => ({ registered: registeredNeedItems(), teams: await teamsNeedItems(), person: await humanNeedItems(declared) });
	const before = await lists();
	assert.deepEqual(before.registered.map(({ id }) => id), [kept]);
	const { refused, mark } = await commit(async (tx) => ({ refused: (await putCard(tx, REFUSED_LABEL)).id, mark: (await ask(tx, "Read back?")).id }));
	await until("the refused card read back", () => needItems().some(({ id }) => id === mark));
	assert.ok((await read().snapshot(Needs, ctx) as NeedsDoc).registeredItems![refused], "the refused card is stored, waiting");
	const after = await lists();
	assert.equal(JSON.stringify(after.registered), JSON.stringify(before.registered), "the registered bucket is as before");
	assert.equal(JSON.stringify(after.teams.registered), JSON.stringify(before.teams.registered), "teamsNeedItems' registered bucket too");
	assert.deepEqual(after.teams.items.map(({ id }) => id), [...before.teams.items.map(({ id }) => id), mark], "and its built-ins, with the one asked since");
	assert.deepEqual(after.person.map(({ id }) => id), [asked, mark, kept], "the person's list leaves it out as it did");
	assert.doesNotMatch(JSON.stringify(after), new RegExp(`${refused}"|PROJECTOR WORDS|INTERNAL WORDS|${REFUSED_LABEL}`, "u"));
	step("a card its projection refuses is in no list, and every list's other rows are as they were");
}));

// #1383, P5g-1b: a person-only card reaches the person's list only with its owner's exact current revision, read in the
// same commit; typed only with the preview on in that commit and its fields declared, else the status-only frame (the
// engine's frame, its kind and that revision), and then its projector is never called.
await test("person-only cards for the person, in SQLite: the owner's revision, status-only while off or undeclared", () => withWakeStore(async ({ commit, read, preview }) => {
	const ctx = BACKGROUND_CONTEXT;
	const ids = await commit(projectIn);
	await commit((tx) => putTeam(tx, teamFixture(ids)));
	await preview();
	for (const kind of personOnlyKinds) definePersonOnlyKind(kind);
	const library = (await read().snapshot(Library, ctx))!;
	const agents = (await read().snapshot(Agents, ctx))!.agents;
	const host = { inbox: new Inbox(), conversations: () => library.conversations, features: [], working: () => false } as unknown as Host;
	const sent: unknown[] = [];
	const engine = { harness: read, context: () => ctx, library: () => library, agents: () => agents,
		broadcast(...given: unknown[]) { sent.push(given); }, log() {} } as unknown as Engine;
	await projects(host, engine).start!();
	await needs(host, engine).start!();
	const fromLead: TeamCardOrigin = { projectId, team, by: { agentId: lead, conversationId: ids.current } };
	// The card's own data says revision 99: nothing may take a revision from it.
	const put = (kind: string, conversationId: number, origin?: TeamCardOrigin) => commit(async (tx) => JSON.parse(JSON.stringify(
		await putTeamNeed(tx, { kind, projectId, conversationId, callId: null, createdAt: 60, data: { label: "Card", internal: "INTERNAL WORDS", revision: 99 } } as never, origin))) as { id: string });
	const rule = await put("teamRule", ids.current, fromLead);
	const removal = await put("teamRemoval", ids.root);
	const asked = await commit(async (tx) => (await putNeed(tx, { kind: "question", projectId, conversationId: ids.current, callId: null, createdAt: 50, question: "Asked below?" })).id);
	await until("cards read back", () => registeredNeedItems().length === 2 && needItems().some(({ id }) => id === asked));

	const before = await teamsNeedItems();
	const builtins = JSON.stringify(before.items);
	const bucket = JSON.stringify(before.registered);
	assert.deepEqual(before.registered.map(({ id }) => id), [rule.id, removal.id]);
	assert.ok(before.registered.every((row) => !Object.hasOwn(row, "revision")), "the registered bucket gains no revision");

	const FRAME = ["id", "projectId", "conversationId", "rootConversationId", "title", "rootTitle", "agentId", "agentName", "blocking", "createdAt"];
	const revisionOf = new Map([[rule.id, 4], [removal.id, 7]]);
	const asks: { kind: string; card: Record<string, unknown>; read: CommittedEvidence; previewOn: unknown }[] = [];
	const owner = (kind: string) => ({ kind, revisionIn: async (read: CommittedEvidence, given: unknown) => {
		const card = given as { id: string; data: { label: string } };
		asks.push({ kind, card: structuredClone(card) as never, read, previewOn: (await read.doc(Teams))?.preview?.on });
		card.data.label = "MUTATED";
		return revisionOf.get(card.id);
	} });
	const owners = [owner("teamRule"), owner("teamRemoval")];
	const declared = [{ kind: "teamRule", fields: ["label"] }];
	const both = [...declared, { kind: "teamRemoval", fields: ["label"] }];
	const listed = async (admissions: unknown, revisions: unknown, scope?: unknown) => {
		const from = projectorCalls.length;
		const rows = (await humanNeedItems(admissions as never, scope as never, revisions as never)) as unknown as Record<string, unknown>[];
		return { rows, projected: projectorCalls.slice(from), byId: (id: string) => rows.find((row) => row.id === id) };
	};
	const builtinsOf = (rows: Record<string, unknown>[]) => JSON.stringify(rows.filter((row) => row.id !== rule.id && row.id !== removal.id));

	{
		const { rows, projected, byId } = await listed(declared, owners);
		assert.deepEqual(projected, ["teamRule"], "only the declared kind's projector is called");
		const typed = byId(rule.id)!, status = byId(removal.id)!;
		assert.deepEqual(Object.keys(typed), [...FRAME, "askedIn", "kind", "revision", "label"]);
		assert.equal(typed.revision, 4);
		assert.equal(typed.label, "Card", "what the owner was given was a copy");
		assert.deepEqual(Object.keys(status), [...FRAME, "kind", "revision"]);
		assert.deepEqual(status, { id: removal.id, projectId, conversationId: ids.root, rootConversationId: ids.root, title: orchestratorAgent, rootTitle: orchestratorAgent,
			agentId: orchestratorAgent, agentName: orchestratorAgent, blocking: false, createdAt: 60, kind: "teamRemoval", revision: 7 }, "the engine's frame, not a projector's");
		assert.equal(builtinsOf(rows), builtins, "the built-ins exactly as framed");
		assert.deepEqual(asks.map(({ kind }) => kind), ["teamRule", "teamRemoval"]);
		assert.notEqual(asks[0]!.read, asks[1]!.read, "each owner is given a reading of its own, never the commit");
		assert.deepEqual(asks.map(({ previewOn }) => previewOn), [true, true]);
		for (const { card } of asks) {
			assert.deepEqual(card.data, { label: "Card", internal: "INTERNAL WORDS", revision: 99 }, "the owner is given the card as stored");
			assert.equal(card.kind, card.id === rule.id ? "teamRule" : "teamRemoval");
		}
		assert.equal(JSON.stringify((await teamsNeedItems()).registered), bucket, "nothing stored was changed by an owner");
	}
	step("typed with its fields declared and the preview on, status-only before its owner's fields: each with its owner's revision");

	asks.length = 0;
	for (const admissions of [[], declared, both]) {
		for (const revisions of [[], undefined]) {
			const { rows, projected } = await listed(admissions, revisions);
			assert.equal(JSON.stringify(rows), builtins, `no owner's revision: ${JSON.stringify(admissions)}`);
			assert.deepEqual(projected, [], "and no projector asked");
		}
	}
	step("registration, a projection or declared fields alone show no person-only card");

	const evidence: unknown[] = [-1, 1.5, "4", Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, null, undefined, { revision: 4 }, [4], true, 4n];
	for (const value of evidence) {
		const { rows, projected } = await listed(both, [{ kind: "teamRule", revisionIn: () => value }, { kind: "teamRemoval", revisionIn: async () => value }]);
		assert.equal(JSON.stringify(rows), builtins, `revision ${String(value)}`);
		assert.deepEqual(projected, []);
	}
	const thrown = await listed(both, [{ kind: "teamRule", revisionIn: () => { throw new Error("OWNER WORDS"); } },
		{ kind: "teamRemoval", revisionIn: () => Promise.reject(new Error("OWNER WORDS")) }]);
	assert.equal(JSON.stringify(thrown.rows), builtins, "an owner that throws shows nothing and says nothing");
	assert.deepEqual(thrown.projected, []);
	const zero = await listed([], [{ kind: "teamRemoval", revisionIn: () => 0 }]);
	assert.equal(zero.byId(removal.id)?.revision, 0, "revision 0 is a revision");
	step("a revision that is not a nonnegative safe integer, or an owner that throws, shows no card");

	let called = 0;
	const counted = () => { called += 1; return 4; };
	for (const [index, revisions] of [
		null, "teamRule", { kind: "teamRule", revisionIn: counted },
		[{ kind: "teamRule", revisionIn: counted }, { kind: "teamRule", revisionIn: counted }],
		[{ kind: "teamRule", revisionIn: counted, fields: ["label"] }], [{ kind: "teamRule" }], [{ kind: "teamRule", revisionIn: 4 }],
		[{ revisionIn: counted }], [{ kind: "", revisionIn: counted }], [{ kind: " ", revisionIn: counted }], [{ kind: " teamRule", revisionIn: counted }],
		[{ kind: TEST_KIND, revisionIn: counted }], [{ kind: "question", revisionIn: counted }], [{ kind: "neverRegistered", revisionIn: counted }],
		[{ get kind(): string { throw new Error("DECLARATION WORDS"); }, revisionIn: counted }, { kind: "teamRemoval", revisionIn: counted }],
	].entries()) {
		const { rows, projected } = await listed(both, revisions);
		assert.equal(JSON.stringify(rows), builtins, `no reader from declaration ${index}`);
		assert.deepEqual(projected, []);
	}
	assert.equal(called, 0, "a reader not declared exactly is never called");
	for (const fields of [[" "], ["\t"], ["label", " "], ["revision"], ["label", "revision"], ["partHidden"], []]) {
		const { projected, byId } = await listed([{ kind: "teamRule", fields }], owners);
		assert.deepEqual(Object.keys(byId(rule.id)!), [...FRAME, "askedIn", "kind", "revision"], `status-only by ${JSON.stringify(fields)}`);
		assert.deepEqual(projected, []);
	}
	step("a revision declaration not exactly an owner's, of one of the nine, declares nothing; blank or reserved fields keep a card status-only");

	// The preview as committed, read in the list's own commit: written here straight to the store, with no event or reload.
	const setPreview = (on: boolean) => commit(async (tx) => { (await tx.doc(Teams)).preview = { on, at: Date.now() }; });
	await setPreview(false);
	asks.length = 0;
	{
		const { rows, projected, byId } = await listed(both, owners);
		assert.deepEqual(projected, [], "no projector while the preview is off");
		assert.deepEqual(asks.map(({ previewOn }) => previewOn), [false, false], "the owners read the same commit");
		const status = byId(rule.id)!;
		const question = byId(asked)!;
		assert.deepEqual(Object.keys(status).filter((key) => key !== "askedIn"), [...FRAME, "kind", "revision"]);
		for (const key of ["projectId", "conversationId", "rootConversationId", "title", "rootTitle", "agentId", "agentName", "askedIn"]) {
			assert.deepEqual(status[key], question[key], `${key} as the built-in from the same conversation, in the same read`);
		}
		assert.deepEqual([status.kind, status.revision, byId(removal.id)?.revision], ["teamRule", 4, 7]);
		assert.equal(byId(removal.id)?.label, undefined);
		assert.equal(rows.length, before.items.length + 2);
	}
	await setPreview(true);
	revisionOf.set(rule.id, 5);
	{
		const { projected, byId } = await listed(both, owners);
		assert.deepEqual(projected, ["teamRule", "teamRemoval"], "typed again once the preview is on again");
		assert.deepEqual([byId(rule.id)?.revision, byId(rule.id)?.label, byId(removal.id)?.revision, byId(removal.id)?.label], [5, "Card", 7, "Card"], "the revision is the owner's now");
	}
	step("with the preview off in the same commit, the status-only frame alone, and no projector asked");

	asks.length = 0;
	for (const scope of ["p-elsewhere", 7, null]) {
		const { rows, projected } = await listed(both, owners, scope);
		assert.deepEqual([rows, projected], [[], []], `scope ${JSON.stringify(scope)}`);
	}
	assert.deepEqual(asks, [], "no owner is asked of a card out of scope");
	const all = await listed(both, owners, projectId);
	assert.equal(all.rows.length, before.items.length + 2);
	const wire = JSON.stringify([all.rows, sent]);
	assert.doesNotMatch(wire, /INTERNAL WORDS|MUTATED|"revision":99|payload-|Payload|origins|"card"|"by"|"person"/);
	assert.ok(!JSON.stringify(sent).includes(rule.id) && !JSON.stringify(sent).includes(removal.id), "the event still sends no registered card");
	const after = await teamsNeedItems();
	assert.deepEqual([JSON.stringify(after.items), JSON.stringify(after.registered)], [builtins, bucket], "teamsNeedItems is as before");
	step("out of scope, no owner is asked; nothing of a card's data, origin or stored revision reaches the list");
}));

// #1383, P5g-1c: the person's list reads `pi2.needs` as committed in its own commit, with its framing and the owners'
// readings, never the copy the last reload took. With that reload held off, a card changed, withdrawn or put just before
// is listed as stored, so an owner's revision read now is never put beside words that are no longer the card's; where
// the store has no Needs, none is made and nothing a copy holds is listed; a store that cannot be read lists nothing.
await test("the person's list, in SQLite: Needs as committed in the list's own commit, never the last reload's copy", () => withWakeStore(async ({ commit, read, preview }) => {
	const ctx = BACKGROUND_CONTEXT;
	const ids = await commit(projectIn);
	await commit((tx) => putTeam(tx, teamFixture(ids)));
	await preview();
	for (const kind of personOnlyKinds) definePersonOnlyKind(kind);
	const library = (await read().snapshot(Library, ctx))!;
	const agents = (await read().snapshot(Agents, ctx))!.agents;
	const host = { inbox: new Inbox(), conversations: () => library.conversations, features: [], working: () => false } as unknown as Host;
	const engineOf = (harness: () => unknown) => ({ harness, context: () => ctx, library: () => library, agents: () => agents, broadcast() {}, log() {} }) as unknown as Engine;
	// Needs reads the store through this: its reload can be held off, or given a copy of Needs the store does not hold.
	let held: ReturnType<typeof gate> | undefined;
	let copy: NeedsDoc | undefined;
	const throughNeeds = {
		commit: (edit: unknown, given: unknown) => read().commit(edit as never, given as never),
		observeCommits: (observer: unknown) => read().observeCommits(observer as never),
		snapshot: async (token: unknown, given: unknown) => {
			if (token === Needs && copy !== undefined) return structuredClone(copy);
			if (token === Needs) await held?.promise;
			return read().snapshot(token as never, given as never);
		},
	};
	const hasNeeds = () => commit((tx) => tx.hasDoc(Needs));
	const asked: string[] = [];
	// An owner reads in the list's own commit: the card's version as committed there, or else 1, the version its proved target gives.
	const owners = ["teamRule", "teamRemoval"].map((kind) => ({ kind, revisionIn: async (read: CommittedEvidence, given: { id: string }) => {
		asked.push(given.id);
		const stored = ((await read.doc(Needs)) as NeedsDoc | undefined)?.registeredItems?.[given.id];
		return (stored?.data as { version?: number } | undefined)?.version ?? 1;
	} }));
	const both = [{ kind: "teamRule", fields: ["label"] }, { kind: "teamRemoval", fields: ["label"] }];
	const listed = async () => (await humanNeedItems(both, undefined, owners as never)) as unknown as Record<string, unknown>[];
	const labels = (rows: readonly object[]) => rows.map((row) => [(row as { id: string }).id, (row as { label?: unknown }).label]);

	assert.equal(await hasNeeds(), false, "a store where Needs was never put");
	copy = { items: {}, next: 42, registeredItems: { n41: { id: "n41", kind: "teamRule", projectId, conversationId: ids.current, callId: null, createdAt: 60,
		data: { label: "Stale words", version: 1 } } } } as unknown as NeedsDoc;
	await projects(host, engineOf(read)).start!();
	await needs(host, engineOf(() => throughNeeds)).start!();
	assert.deepEqual(labels(registeredNeedItems()), [["n41", "Stale words"]], "the copy Needs last read holds a card the store does not");
	assert.deepEqual(await listed(), [], "nothing of the copy where the store has no Needs");
	assert.deepEqual(await humanNeedItems([], projectId), []);
	assert.deepEqual(asked, [], "and no owner is asked");
	assert.equal(await hasNeeds(), false, "the list makes no Needs");
	assert.equal(await read().snapshot(Needs, ctx), undefined);
	copy = undefined;
	step("where the store has no Needs, the list makes none and shows nothing of a copy last read");

	const fromLead: TeamCardOrigin = { projectId, team, by: { agentId: lead, conversationId: ids.current } };
	const put = (kind: string, conversationId: number, label: string, createdAt: number, origin?: TeamCardOrigin) => commit(async (tx) => JSON.parse(JSON.stringify(
		await putTeamNeed(tx, { kind, projectId, conversationId, callId: null, createdAt, data: { label, version: 1 } } as never, origin))) as { id: string });
	const changed = await put("teamRule", ids.current, "Old words", 60, fromLead);
	const withdrawn = await put("teamRemoval", ids.root, "Withdrawn words", 61);
	await until("cards read back", () => JSON.stringify(labels(registeredNeedItems())) === JSON.stringify([[changed.id, "Old words"], [withdrawn.id, "Withdrawn words"]]));
	assert.deepEqual(labels(await listed()), labels(registeredNeedItems()), "read back, the list and the copy agree");

	held = gate();
	await commit(async (tx) => { Object.assign((await needsIn(tx)).registeredItems![changed.id]!, { createdAt: 62, data: { label: "New words", version: 2 } }); });
	assert.equal(await commit(async (tx) => (await withdrawNeed(tx, withdrawn.id))?.id), withdrawn.id);
	const added = await put("teamRule", ids.current, "Added words", 63, fromLead);
	const stale = [[changed.id, "Old words"], [withdrawn.id, "Withdrawn words"]];
	assert.deepEqual(labels(registeredNeedItems()), stale, "with the reload held off, the copy is as last read");
	asked.length = 0;
	const rows = await listed();
	assert.deepEqual(rows.map(({ id, label, revision, createdAt }) => [id, label, revision, createdAt]), [[changed.id, "New words", 2, 62], [added.id, "Added words", 1, 63]],
		"as committed: the owner's revision beside the card's own words now");
	assert.deepEqual(asked, [changed.id, added.id], "no owner is asked of a withdrawn card");
	assert.doesNotMatch(JSON.stringify(rows), /Old words|Withdrawn words|Stale words/);
	const setPreview = (on: boolean) => commit(async (tx) => { (await tx.doc(Teams)).preview = { on, at: Date.now() }; });
	await setPreview(false);
	assert.deepEqual((await listed()).map((row) => [row.id, row.revision, row.createdAt, Object.hasOwn(row, "label")]), [[changed.id, 2, 62, false], [added.id, 1, 63, false]],
		"the status-only frame is of the card as committed too");
	await setPreview(true);
	assert.deepEqual(labels((await teamsNeedItems()).registered), stale, "teamsNeedItems is as before: the copy last read");
	step("a card changed, withdrawn or put while the reload is held off is listed as committed, with its owner's revision of it");

	const repair = (await read().snapshot(Needs, ctx))!.items;
	await commit(async (tx) => { (await needsIn(tx)).items = null as never; });
	asked.length = 0;
	await assert.rejects(listed(), { name: "Error", message: "The cards waiting for you cannot be read." }, "a Needs that cannot be read lists nothing, never the copy");
	assert.deepEqual(asked, []);
	await commit(async (tx) => { (await needsIn(tx)).items = repair as never; });
	assert.deepEqual(labels(registeredNeedItems()), stale, "the copy was still there to fall back on");
	step("a Needs that cannot be read fails the list, with no owner asked, rather than falling back to the copy");

	held.resolve();
	held = undefined;
	await until("the copy read again", () => JSON.stringify(labels(registeredNeedItems())) === JSON.stringify([[changed.id, "New words"], [added.id, "Added words"]]));
	assert.equal(JSON.stringify(await listed()), JSON.stringify(rows), "once read again, the same list");
	step("once the reload is let go, the copy catches up with what the list already showed");
}));

// #1383, P5g-1d (#1663): a store whose waiting cards cannot be read fails the person's list, as a Needs that cannot be
// read does, rather than listing nothing and so hiding the built-in approvals that still wait; the legacy routes are as
// they were. A person-only card off its own project's conversation, or under an id that is not its own alone, is in no
// row of an unscoped or a project's list, and neither its owner nor its projector is asked of it.
await test("the person's list, in SQLite: a damaged card store fails it; a misplaced or aliased person-only card is never asked of", () => withWakeStore(async ({ commit, read, preview }) => {
	const ctx = BACKGROUND_CONTEXT;
	const ids = await commit(projectIn);
	await commit((tx) => putTeam(tx, teamFixture(ids)));
	await preview();
	for (const kind of personOnlyKinds) definePersonOnlyKind(kind);
	// Another project with a conversation of its own, and a conversation of no project.
	const elsewhere = "p-elsewhere-1663";
	const { theirs, loose } = await commit(async (tx) => {
		const { conversations } = await tx.doc(Library);
		const make = async (given: Meta) => {
			const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			conversations[id] = given;
			return id;
		};
		const theirs = await make(meta("Theirs", { projectId: elsewhere, agentId: orchestratorAgent }));
		const loose = await make(meta("Loose", { agentId: orchestratorAgent }));
		(await tx.doc(Projects)).projects[elsewhere] = project(elsewhere, { orchestratorId: orchestratorAgent, conversation: theirs });
		return { theirs, loose };
	});
	const library = (await read().snapshot(Library, ctx))!;
	const agents = (await read().snapshot(Agents, ctx))!.agents;
	const waiting = new Inbox();
	const host = { inbox: waiting, conversations: () => library.conversations, features: [], working: () => false } as unknown as Host;
	const engine = { harness: read, context: () => ctx, library: () => library, agents: () => agents, broadcast() {}, log() {} } as unknown as Engine;
	await projects(host, engine).start!();
	const needsPart = needs(host, engine);
	waiting.onChange = () => needsPart.inboxChanged?.();
	await needsPart.start!();

	const approval = waiting.ask({ id: "1663", kind: "approval", conversationId: ids.root, callId: "call-1663", tool: "bash", arguments: { command: "make" }, question: null, createdAt: 40 }, api, ctx);
	const question = await commit(async (tx) => (await putNeed(tx, { kind: "question", projectId, conversationId: ids.current, callId: null, createdAt: 50, question: "Asked below?" })).id);
	const fromLead: TeamCardOrigin = { projectId, team, by: { agentId: lead, conversationId: ids.current } };
	const put = (kind: string, conversationId: number, createdAt: number, origin?: TeamCardOrigin) => commit(async (tx) => (await putTeamNeed(tx,
		{ kind, projectId, conversationId, callId: null, createdAt, data: { label: "Card", internal: "INTERNAL WORDS" } } as never, origin)).id);
	const kept = await put("teamRule", ids.current, 60, fromLead);
	const builtins = ["1663", question];
	await until("waiting read back", () => registeredNeedItems().length === 1 && JSON.stringify(needItems().map(({ id }) => id)) === JSON.stringify(builtins));

	const asked: string[] = [];
	const owners = personOnlyKinds.map((kind) => ({ kind, revisionIn: (_read: CommittedEvidence, given: { id: string }) => { asked.push(given.id); return 3; } }));
	const declared = personOnlyKinds.map((kind) => ({ kind, fields: ["label"] }));
	const listed = async (scope?: unknown) => {
		asked.length = 0;
		const from = projectorCalls.length;
		const rows = (await humanNeedItems(declared, scope as never, owners as never)) as unknown as Record<string, unknown>[];
		return { ids: rows.map(({ id }) => id), asked: [...asked], projected: projectorCalls.slice(from) };
	};
	const whole = { ids: [...builtins, kept], asked: [kept], projected: ["teamRule"] };
	assert.deepEqual(await listed(), whole, "the approval, the question and the card, each owner asked once");
	assert.deepEqual(await listed(projectId), whole);

	// What a broken store could hold. With the person-only cards' store unreadable, the list fails, and nothing is asked.
	const stored = async () => (await read().snapshot(Needs, ctx)) as NeedsDoc;
	const repair = structuredClone(await stored());
	const damaged: [string, (doc: NeedsDoc) => void][] = [
		["cards as text", (doc) => { doc.registeredItems = "damaged" as never; }],
		["cards as null", (doc) => { doc.registeredItems = null as never; }],
		["cards as a list", (doc) => { doc.registeredItems = [] as never; }],
		["origins as text", (doc) => { doc.origins = "damaged" as never; }],
		["origins as a list", (doc) => { doc.origins = [] as never; }],
		["built-ins as a number", (doc) => { doc.items = 7 as never; }],
	];
	for (const [name, damage] of damaged) {
		await commit(async (tx) => damage(await needsIn(tx)));
		for (const scope of [undefined, projectId]) {
			asked.length = 0;
			const from = projectorCalls.length;
			await assert.rejects(humanNeedItems(declared, scope, owners as never), { message: "The cards waiting for you cannot be read." }, `${name}: not an empty list`);
			assert.deepEqual([asked, projectorCalls.slice(from)], [[], []], `${name}: no owner or projector asked`);
		}
		if (name.startsWith("cards")) {
			// The legacy routes read the built-ins as before, the approval among them.
			await until(`${name} read back`, () => registeredNeedItems().length === 0);
			assert.deepEqual(needItems().map(({ id }) => id), builtins, `${name}: needItems`);
			assert.deepEqual((await teamsNeedItems()).items.map(({ id }) => id), builtins, `${name}: teamsNeedItems`);
		}
		await commit(async (tx) => { Object.assign(await needsIn(tx), structuredClone(repair)); });
		assert.deepEqual(await listed(), whole, `${name}: repaired`);
	}
	step("a store whose waiting cards cannot be read fails the person's list, with no owner or projector asked; the legacy routes are as they were");

	// Person-only cards off their own project's conversation, each put whole and then moved.
	const misplaced: Record<string, (card: Record<string, unknown>) => void> = {
		"no project": (card) => { delete card.projectId; },
		"a null project": (card) => { card.projectId = null; },
		"an empty project": (card) => { card.projectId = ""; },
		"another project than its conversation's": (card) => { card.projectId = elsewhere; },
		"a conversation of another project": (card) => { card.conversationId = theirs; },
		"a conversation of no project": (card) => { card.conversationId = loose; },
		"a conversation that is missing": (card) => { card.conversationId = 987_654; },
	};
	const moved = new Map<string, string>();
	for (const [index, [name, move]] of Object.entries(misplaced).entries()) {
		const id = await put(personOnlyKinds[index % 2 === 0 ? 1 : 8]!, ids.root, 61 + index);
		await commit(async (tx) => move((await needsIn(tx)).registeredItems![id] as unknown as Record<string, unknown>));
		moved.set(id, name);
	}
	for (const scope of [undefined, projectId, elsewhere]) {
		assert.deepEqual(await listed(scope), scope === elsewhere ? { ids: [], asked: [], projected: [] } : whole, `scope ${String(scope)}: none of ${[...moved.values()].join(", ")}`);
	}
	const setPreview = (on: boolean) => commit(async (tx) => { (await tx.doc(Teams)).preview = { on, at: Date.now() }; });
	await setPreview(false);
	assert.deepEqual(await listed(), { ...whole, projected: [] }, "status-only, the misplaced cards are still never asked of");
	await setPreview(true);
	await commit(async (tx) => { for (const id of moved.keys()) delete (await needsIn(tx)).registeredItems![id]; });
	step("a person-only card of no project, or off its own project's conversation, is in no list, and its owner and projector are never asked");

	// Ids that are not a card's own alone: a copy under another key, a record under a key not its id, a built-in of the same id.
	const aliased = await put("teamSettings", ids.root, 70);
	const misfiled = await put("teamPlanItem", ids.root, 71);
	const shared = await put("workWake", ids.root, 72);
	await commit(async (tx) => {
		const doc = await needsIn(tx);
		const cards = doc.registeredItems!;
		cards[`${aliased}-alias`] = JSON.parse(JSON.stringify(cards[aliased]!));
		cards.n987654 = { ...JSON.parse(JSON.stringify(cards[misfiled]!)), id: "n987655" };
		delete cards[misfiled];
		doc.items[shared] = { kind: "question", id: shared, projectId, conversationId: ids.root, callId: null, createdAt: 72, question: "Shares an id?" };
	});
	for (const scope of [undefined, projectId]) {
		assert.deepEqual(await listed(scope), whole, `scope ${String(scope)}: no aliased, misfiled or shared id, and none of them asked of`);
	}
	await setPreview(false);
	assert.deepEqual(await listed(), { ...whole, projected: [] });
	await setPreview(true);
	step("a person-only card under an id that is not its own alone is in no list, and its owner and projector are never asked");

	assert.ok(waiting.answer("1663", "deny"));
	assert.equal(await approval, "deny");
}));

// #1383, P5g-1g: a person-only card is of its own ids alone. Stored under a key that is not its own card id, or of a
// conversation given as text, a list or any number but a positive safe integer ("5" or [5] would read as conversation
// 5), or with a time that is not a finite number, which the answer path never takes (#1678 N3), it is not looked up,
// framed, sorted, projected or asked of, and the rest of the list stands. A waiting record that is not
// an object fails the list with its fixed words, never a raw TypeError or an empty list. The list stores nothing, and
// the legacy routes are as they were.
await test("the person's list, in SQLite: a person-only card's ids are proved before any lookup; a damaged record fails it", () => withWakeStore(async ({ commit, read, preview }) => {
	const ctx = BACKGROUND_CONTEXT;
	const ids = await commit(projectIn);
	await commit((tx) => putTeam(tx, teamFixture(ids)));
	await preview();
	for (const kind of personOnlyKinds) definePersonOnlyKind(kind);
	const library = (await read().snapshot(Library, ctx))!;
	const agents = (await read().snapshot(Agents, ctx))!.agents;
	const waiting = new Inbox();
	const host = { inbox: waiting, conversations: () => library.conversations, features: [], working: () => false } as unknown as Host;
	const engine = { harness: read, context: () => ctx, library: () => library, agents: () => agents, broadcast() {}, log() {} } as unknown as Engine;
	await projects(host, engine).start!();
	const needsPart = needs(host, engine);
	waiting.onChange = () => needsPart.inboxChanged?.();
	await needsPart.start!();

	const approval = waiting.ask({ id: "1383-g", kind: "approval", conversationId: ids.root, callId: "call-1383-g", tool: "bash", arguments: { command: "make" }, question: null, createdAt: 40 }, api, ctx);
	const question = await commit(async (tx) => (await putNeed(tx, { kind: "question", projectId, conversationId: ids.current, callId: null, createdAt: 50, question: "Asked below?" })).id);
	const fromLead: TeamCardOrigin = { projectId, team, by: { agentId: lead, conversationId: ids.current } };
	const put = (kind: string, createdAt: number) => commit(async (tx) => (await putTeamNeed(tx,
		{ kind, projectId, conversationId: ids.current, callId: null, createdAt, data: { label: "Card" } } as never, fromLead)).id);
	const kept = await put("teamRule", 60);
	const builtins = ["1383-g", question];
	await until("waiting read back", () => registeredNeedItems().length === 1 && JSON.stringify(needItems().map(({ id }) => id)) === JSON.stringify(builtins));

	const asked: string[] = [];
	const owners = personOnlyKinds.map((kind) => ({ kind, revisionIn: (_read: CommittedEvidence, given: { id: string }) => { asked.push(given.id); return 3; } }));
	const declared = personOnlyKinds.map((kind) => ({ kind, fields: ["label"] }));
	const stored = async () => JSON.stringify(await Promise.all([Needs, Library, Agents, Projects, Teams].map((token) => read().snapshot(token as never, ctx))));
	const listed = async (scope?: unknown) => {
		asked.length = 0;
		const from = projectorCalls.length;
		const before = await stored();
		const rows = (await humanNeedItems(declared, scope as never, owners as never)) as unknown as Record<string, unknown>[];
		assert.equal(await stored(), before, "the list stores nothing");
		return { ids: rows.map(({ id }) => id), asked: [...asked], projected: projectorCalls.slice(from) };
	};
	const whole = { ids: [...builtins, kept], asked: [kept], projected: ["teamRule"] };
	assert.deepEqual(await listed(), whole, "the approval, the question and the card, its owner asked once");

	// Each put whole, of the very conversation the kept card is of, and then given ids that only alias it.
	const real = ids.current;
	type Cards = Record<string, Record<string, unknown>>;
	const rekeyed = (key: string) => (cards: Cards, id: string) => {
		cards[key] = { ...cards[id]!, id: key };
		delete cards[id];
	};
	const unproved: Record<string, (cards: Cards, id: string) => void> = {
		"its conversation as text": (cards, id) => { cards[id]!.conversationId = String(real); },
		"its conversation as a list": (cards, id) => { cards[id]!.conversationId = [real]; },
		"its conversation as zero": (cards, id) => { cards[id]!.conversationId = 0; },
		"its conversation below zero": (cards, id) => { cards[id]!.conversationId = -real; },
		"its conversation as a fraction": (cards, id) => { cards[id]!.conversationId = real + 0.5; },
		"its conversation past a safe integer": (cards, id) => { cards[id]!.conversationId = 2 ** 53; },
		"its conversation as null": (cards, id) => { cards[id]!.conversationId = null; },
		"no conversation": (cards, id) => { delete cards[id]!.conversationId; },
		"its id as a number": (cards, id) => { cards[id]!.id = Number(id.slice(1)); },
		"under a key that is not a card id": rekeyed("card-1383"),
		"under a card id with a leading zero": rekeyed("n01383"),
		// #1678 N3: the answer path takes only a finite time (`waitingCard`); the list frames and sorts by none other.
		"its time as text": (cards, id) => { cards[id]!.createdAt = "60"; },
		"its time as null": (cards, id) => { cards[id]!.createdAt = null; },
		"no time": (cards, id) => { delete cards[id]!.createdAt; },
		"its time as true": (cards, id) => { cards[id]!.createdAt = true; },
		"its time as a list": (cards, id) => { cards[id]!.createdAt = [60]; },
		"its time as an object": (cards, id) => { cards[id]!.createdAt = { at: 60 }; },
	};
	const moved: string[] = [];
	for (const [index, [name, move]] of Object.entries(unproved).entries()) {
		const id = await put(personOnlyKinds[index % personOnlyKinds.length]!, 61 + index);
		await commit(async (tx) => move((await needsIn(tx)).registeredItems as unknown as Cards, id));
		moved.push(name);
	}
	await until("the moved cards read back", () => registeredNeedItems().length === 1 + moved.length);
	for (const scope of [undefined, projectId]) {
		assert.deepEqual(await listed(scope), whole, `scope ${String(scope)}: none of ${moved.join(", ")}`);
	}
	const setPreview = (on: boolean) => commit(async (tx) => { (await tx.doc(Teams)).preview = { on, at: Date.now() }; });
	await setPreview(false);
	assert.deepEqual(await listed(), { ...whole, projected: [] }, "status-only, an unproved card is still never asked of");
	await setPreview(true);
	const legacy = await teamsNeedItems();
	assert.deepEqual(legacy.items.map(({ id }) => id), builtins, "teamsNeedItems frames the built-ins as before");
	assert.equal(legacy.registered.length, 1 + moved.length, "and every registered card, as before");
	assert.deepEqual(needItems().map(({ id }) => id), builtins, "needItems is as before");

	// Left unframed, a card with no finite time still names its id: a built-in stored under the same id is in no row either.
	const timeless = await put("teamRule", 80);
	await commit(async (tx) => {
		const doc = await needsIn(tx);
		(doc.registeredItems as unknown as Cards)[timeless]!.createdAt = "80";
		doc.items[timeless] = { kind: "question", id: timeless, projectId, conversationId: real, callId: null, createdAt: 80, question: "Shares an id?" };
	});
	for (const scope of [undefined, projectId]) {
		assert.deepEqual(await listed(scope), whole, `scope ${String(scope)}: neither the timeless card nor the built-in sharing its id`);
	}
	await commit(async (tx) => {
		const doc = await needsIn(tx);
		delete doc.items[timeless];
		delete doc.registeredItems![timeless];
	});
	assert.deepEqual(await listed(), whole);
	step("a person-only card whose key, conversation or time does not name it alone is never looked up, framed, projected or asked of");

	// Records that are not objects: any could be an approval that still waits, or a card of any id.
	const repair = structuredClone((await read().snapshot(Needs, ctx)) as NeedsDoc);
	const damaged: [string, (doc: NeedsDoc) => void][] = [
		["a waiting record as null", (doc) => { doc.items.n9999 = null as never; }],
		["a waiting record as text", (doc) => { doc.items.n9999 = "damaged" as never; }],
		["a waiting record as a list", (doc) => { doc.items.n9999 = [real] as never; }],
		["a card as null", (doc) => { doc.registeredItems!.n9999 = null as never; }],
		["a card as a number", (doc) => { doc.registeredItems!.n9999 = real as never; }],
		["a card as a list", (doc) => { doc.registeredItems!.n9999 = [real] as never; }],
		["the kept card as null", (doc) => { doc.registeredItems![kept] = null as never; }],
		["built-ins as null", (doc) => { doc.items = null as never; }],
		["cards as a number", (doc) => { doc.registeredItems = real as never; }],
	];
	for (const [name, damage] of damaged) {
		await commit(async (tx) => damage(await needsIn(tx)));
		const before = await stored();
		for (const scope of [undefined, projectId]) {
			asked.length = 0;
			const from = projectorCalls.length;
			await assert.rejects(humanNeedItems(declared, scope, owners as never), { name: "Error", message: "The cards waiting for you cannot be read." }, `${name}: its words, not a TypeError or an empty list`);
			assert.deepEqual([asked, projectorCalls.slice(from)], [[], []], `${name}: no owner or projector asked`);
		}
		assert.equal(await stored(), before, `${name}: nothing stored by the list`);
		await commit(async (tx) => { Object.assign(await needsIn(tx), structuredClone(repair)); });
		assert.deepEqual(await listed(), whole, `${name}: repaired`);
	}
	await until("the repaired store read back", () => registeredNeedItems().length === 1 + moved.length);
	step("a waiting record that is not an object fails the person's list with its words, before any owner or projector is asked");

	assert.ok(waiting.answer("1383-g", "deny"));
	assert.equal(await approval, "deny");
}));

// #1383, P5g-1e: an owner reading a card's revision is given no commit, draft or Session, only frozen copies of the
// session documents present in the list's own commit. A missing one is never made; a write to a copy changes nothing
// stored and nothing a later owner reads; a document that could migrate, or of another scope, is refused; the reading
// ends with its owner's call, and waits out what it started; and the list is still one commit.
await test("an owner's reading, in SQLite: copies of documents present in the list's commit, never the commit", () => withWakeStore(async ({ commit, read, preview }) => {
	const ctx = BACKGROUND_CONTEXT;
	const ids = await commit(projectIn);
	await commit((tx) => putTeam(tx, teamFixture(ids)));
	await preview();
	for (const kind of personOnlyKinds) definePersonOnlyKind(kind);
	const library = (await read().snapshot(Library, ctx))!;
	const agents = (await read().snapshot(Agents, ctx))!.agents;
	const host = { inbox: new Inbox(), conversations: () => library.conversations, features: [], working: () => false } as unknown as Host;
	const engineOf = (harness: () => unknown) => ({ harness, context: () => ctx, library: () => library, agents: () => agents, broadcast() {}, log() {} }) as unknown as Engine;
	// Needs reaches the store only through this, which counts its commits and has nothing else of the Session.
	let commits = 0;
	const counted = {
		commit: (edit: unknown, given: unknown) => { commits += 1; return read().commit(edit as never, given as never); },
		observeCommits: (observer: unknown) => read().observeCommits(observer as never),
		snapshot: (token: unknown, given: unknown) => read().snapshot(token as never, given as never),
	};
	await projects(host, engineOf(read)).start!();
	await needs(host, engineOf(() => counted)).start!();
	const fromLead: TeamCardOrigin = { projectId, team, by: { agentId: lead, conversationId: ids.current } };
	const put = (kind: string, conversationId: number, createdAt: number, origin?: TeamCardOrigin) => commit(async (tx) => (await putTeamNeed(tx,
		{ kind, projectId, conversationId, callId: null, createdAt, data: { label: "Card" } } as never, origin)).id);
	const rule = await put("teamRule", ids.current, 60, fromLead);
	const removal = await put("teamRemoval", ids.root, 61);
	const asked = await commit(async (tx) => (await putNeed(tx, { kind: "question", projectId, conversationId: ids.current, callId: null, createdAt: 50, question: "Asked below?" })).id);
	await until("cards read back", () => registeredNeedItems().length === 2 && needItems().some(({ id }) => id === asked));
	const stored = async () => JSON.stringify(await Promise.all([Teams, Needs, Library, Agents, Projects, OwnerEvidence].map((token) => read().snapshot(token as never, ctx))));
	const before = await stored();
	const legacy = JSON.stringify([needItems(), await teamsNeedItems()]);
	const both = [{ kind: "teamRule", fields: ["label"] }, { kind: "teamRemoval", fields: ["label"] }];
	const listed = async (first: unknown, later: unknown) => {
		commits = 0;
		const rows = (await humanNeedItems(both, undefined, [{ kind: "teamRule", revisionIn: first }, { kind: "teamRemoval", revisionIn: later }] as never)) as unknown as Record<string, unknown>[];
		assert.equal(commits, 1, "the list is one commit, every owner's reads in it");
		return rows.map(({ id, revision, label }) => [id, revision, label]);
	};

	const refusal = "Only a document opted in for owners' readings is read here.";
	const forged: [unknown, string][] = [
		[{ definition: { ...Teams.definition, version: Teams.definition.version + 1, migrate: () => ({ preview: { on: false, at: 0 } }) } }, refusal],
		[{ definition: { ...OwnerEvidence.definition, migrate: () => ({}) } }, refusal],
		[{ definition: { ...OwnerEvidence.definition, family: true } }, refusal],
		[{ definition: { ...OwnerEvidence.definition, scope: "conversation", history: "latest", fork: "current" } }, refusal],
		[{ definition: { ...OwnerEvidence.definition, scope: "task" } }, refusal],
		[{ get definition(): never { throw new Error("TOKEN WORDS"); } }, refusal],
		[{}, refusal], [null, refusal], ["pi2.teams", refusal], [Teams.definition, refusal],
	];
	const attempt = (write: () => void): string => {
		try {
			write();
			return "written";
		} catch (error) {
			return (error as Error).constructor.name;
		}
	};
	const seen: Record<string, unknown>[] = [];
	let kept: CommittedEvidence | undefined;
	const first = async (reading: CommittedEvidence, given: { id: string }) => {
		kept = reading;
		const teamsCopy = (await reading.doc(Teams)) as any;
		const needsCopy = (await reading.doc(Needs)) as any;
		seen.push({
			keys: Reflect.ownKeys(reading), frozen: Object.isFrozen(reading), previewOn: teamsCopy.preview.on,
			writes: [
				attempt(() => { teamsCopy.preview.on = false; }),
				attempt(() => { delete teamsCopy.preview; }),
				attempt(() => { needsCopy.registeredItems[given.id].data.label = "MUTATED"; }),
				attempt(() => { needsCopy.registeredItems[given.id].data.revision = 99; }),
				attempt(() => { delete needsCopy.registeredItems[given.id]; }),
				attempt(() => { needsCopy.items.planted = { kind: "question" }; }),
				attempt(() => { Object.defineProperty(needsCopy.registeredItems[given.id], "kind", { value: "question" }); }),
			],
			absent: await reading.doc(OwnerEvidence),
			refused: await Promise.all(forged.map(([token]) => reading.doc(token as never).then(() => "read", (error: Error) => error.message))),
		});
		// Started and never awaited: the list waits for them before the next owner, and they make nothing.
		void reading.doc(OwnerEvidence);
		void reading.doc(Teams);
		void reading.doc({ definition: { ...OwnerEvidence.definition, family: true } } as never);
		return 4;
	};
	const later = async (reading: CommittedEvidence) => {
		const needsCopy = (await reading.doc(Needs)) as unknown as NeedsDoc;
		seen.push({ same: reading === kept, previewOn: (await reading.doc(Teams))?.preview?.on, label: (needsCopy.registeredItems![rule]!.data as { label: string }).label,
			kinds: Object.values(needsCopy.registeredItems!).map(({ kind }) => kind), planted: Object.hasOwn(needsCopy.items, "planted"), absent: await reading.doc(OwnerEvidence) });
		return 7;
	};
	assert.deepEqual(await listed(first, later), [[asked, undefined, undefined], [rule, 4, "Card"], [removal, 7, "Card"]]);
	assert.deepEqual(seen, [
		{ keys: ["doc"], frozen: true, previewOn: true, writes: Array(7).fill("TypeError"), absent: undefined, refused: forged.map(([, message]) => message) },
		{ same: false, previewOn: true, label: "Card", kinds: ["teamRule", "teamRemoval"], planted: false, absent: undefined },
	]);
	for (const token of [Teams, Needs, OwnerEvidence]) {
		await assert.rejects(kept!.doc(token as never), { message: "This reading is over." }, "a reading kept past its owner's call reads nothing");
	}
	assert.equal(await stored(), before, "nothing stored was changed by an owner's writes, its refused reads or the reads left running");
	assert.equal(await commit((tx) => tx.hasDoc(OwnerEvidence)), false, "a document missing from the commit is never made");
	step("an owner reads frozen copies of present documents alone; a write or a forged document changes nothing, for it or the owner after it");

	// An owner that writes to its copy unguarded throws: its own card is not shown, and the next owner reads as committed.
	const writer = async (reading: CommittedEvidence) => {
		((await reading.doc(Teams)) as any).preview.on = false;
		return 4;
	};
	const checker = async (reading: CommittedEvidence) => ((await reading.doc(Teams))?.preview?.on === true ? 7 : undefined);
	assert.deepEqual(await listed(writer, checker), [[asked, undefined, undefined], [removal, 7, "Card"]]);
	const creator = async (reading: CommittedEvidence) => ((await reading.doc(OwnerEvidence)) === undefined ? 4 : undefined);
	assert.deepEqual(await listed(creator, creator), [[asked, undefined, undefined], [rule, 4, "Card"], [removal, 4, "Card"]]);
	assert.equal(await stored(), before);
	assert.equal(await commit((tx) => tx.hasDoc(OwnerEvidence)), false);
	assert.equal(JSON.stringify([needItems(), await teamsNeedItems()]), legacy, "the legacy routes are as before");
	step("an owner that writes to its copy shows nothing of its own card and nothing to the next owner; the list stays one commit");
}));

// #1383, P5g-1h: an owner reads only a token opted in, that very object, found before anything of it is read. A token
// whose definition is a getter or a proxy, which could give the check one definition and the commit another, a forged
// version, with or without a migration, and a copy by the same name, version or definition, are each refused with no
// getter or trap run: none can migrate what is stored, or leave a failed read in the commit for the owner after it or
// for the list itself. No owner opts a document in while it reads. Each step reads the store's SQLite file itself.
await test("an owner's reading, in SQLite: only a token opted in, by identity; a forged one runs nothing and spoils nothing", () => withWakeStore(async ({ commit, read, preview }) => {
	const ctx = BACKGROUND_CONTEXT;
	const ids = await commit(projectIn);
	await commit((tx) => putTeam(tx, teamFixture(ids)));
	await preview();
	for (const kind of personOnlyKinds) definePersonOnlyKind(kind);
	const library = (await read().snapshot(Library, ctx))!;
	const agents = (await read().snapshot(Agents, ctx))!.agents;
	const host = { inbox: new Inbox(), conversations: () => library.conversations, features: [], working: () => false } as unknown as Host;
	const engine = { harness: read, context: () => ctx, library: () => library, agents: () => agents, broadcast() {}, log() {} } as unknown as Engine;
	await projects(host, engine).start!();
	await needs(host, engine).start!();
	const fromLead: TeamCardOrigin = { projectId, team, by: { agentId: lead, conversationId: ids.current } };
	const put = (kind: string, conversationId: number, createdAt: number, origin?: TeamCardOrigin) => commit(async (tx) => (await putTeamNeed(tx,
		{ kind, projectId, conversationId, callId: null, createdAt, data: { label: "Card" } } as never, origin)).id);
	const rule = await put("teamRule", ids.current, 60, fromLead);
	const removal = await put("teamRemoval", ids.root, 61);
	await until("cards read back", () => registeredNeedItems().length === 2);

	// Every document as the store's SQLite file holds it: each revision's version and content, and the kinds stored.
	const file = join(process.env.PI2_HOME!, "session.sqlite");
	const inFile = <T>(query: string): T[] => {
		const db = new DatabaseSync(file, { readOnly: true });
		try {
			return db.prepare(query).all() as T[];
		} finally {
			db.close();
		}
	};
	const storedFile = () => JSON.stringify(inFile("SELECT d.id, d.kind, d.retired_at, r.seq, r.kind AS stored, r.version, r.content FROM documents d LEFT JOIN document_revisions r ON r.document_id = d.id ORDER BY d.id, r.seq"));
	const storedKinds = () => inFile<{ kind: string }>("SELECT DISTINCT kind FROM documents ORDER BY kind").map(({ kind }) => JSON.parse(kind) as string);
	assert.ok(storedKinds().includes("pi2.teams") && storedKinds().includes("pi2.needs"));
	const teamsVersions = () => inFile<{ version: number }>("SELECT r.version FROM documents d JOIN document_revisions r ON r.document_id = d.id WHERE d.kind = '\"pi2.teams\"'").map(({ version }) => version);
	assert.deepEqual([...new Set(teamsVersions())], [Teams.definition.version], "pi2.teams is stored at its own version");

	const ran: string[] = [];
	let given = 0;
	const forged = Object.freeze({ ...Teams.definition, version: Teams.definition.version + 1, migrate: () => ({ preview: { on: false, at: 0 }, projects: {} }) });
	const late = Object.freeze(defineDoc(Object.freeze({ kind: "test.optedInLate", version: 1, scope: "session" as const, initial: () => ({ made: true }), checkpointWhen: () => true })));
	const tokens: [string, unknown][] = [
		["a getter giving Teams' definition first, then a forged one that migrates", Object.freeze({ get definition() { ran.push("definition getter"); return given++ === 0 ? Teams.definition : forged; } })],
		["a proxy of Teams' own token", traced("token", Teams, ran)],
		["a token of a proxy of Teams' own definition", Object.freeze({ definition: traced("definition", Teams.definition, ran) })],
		["a forged version of Teams, with no migration", Object.freeze(defineDoc(Object.freeze({ ...Teams.definition, version: Teams.definition.version + 1 })))],
		["a forged version of Teams that migrates", Object.freeze({ definition: forged })],
		["Teams' own definition in a token of its own", Object.freeze({ definition: Teams.definition })],
		["Needs by its name and version alone", Object.freeze(defineDoc(Object.freeze({ ...Needs.definition })))],
		["a document never opted in, missing from the commit", late],
		...optInRefused,
	];
	const NOT_EVIDENCE = "Only a document opted in for owners' readings is read here.";
	const optIn = (token: unknown) => {
		try {
			allowEvidenceDoc(token as never);
			return "opted in";
		} catch (error) {
			return (error as Error).message;
		}
	};
	// The owner after: shown only where it reads Teams and Needs as committed.
	const later = async (reading: CommittedEvidence) => {
		const teamsCopy = await reading.doc(Teams);
		const needsCopy = (await reading.doc(Needs)) as unknown as NeedsDoc | undefined;
		return teamsCopy?.preview?.on === true && (needsCopy?.registeredItems?.[removal]?.data as { label?: string } | undefined)?.label === "Card" ? 7 : undefined;
	};
	const both = [{ kind: "teamRule", fields: ["label"] }, { kind: "teamRemoval", fields: ["label"] }];
	const listed = async (first: unknown, why: string) => {
		const before = storedFile();
		const rows = (await humanNeedItems(both, undefined, [{ kind: "teamRule", revisionIn: first }, { kind: "teamRemoval", revisionIn: later }] as never)) as unknown as Record<string, unknown>[];
		assert.equal(storedFile(), before, `${why}: nothing stored changed, its versions included`);
		return rows.map(({ id, revision, label }) => [id, revision, label]);
	};
	const whole = [[rule, 4, "Card"], [removal, 7, "Card"]];
	assert.deepEqual(await listed(async () => 4, "an owner that reads nothing"), whole);

	const outcomes: string[] = [];
	const guarded = async (reading: CommittedEvidence) => {
		for (const [, token] of tokens) outcomes.push(await reading.doc(token as never).then(() => "read", (error: Error) => error.message));
		// Started and never awaited: refused as well, and waited out before the next owner.
		for (const [, token] of tokens) void reading.doc(token as never);
		outcomes.push(optIn(late), await reading.doc(late as never).then(() => "read", (error: Error) => error.message));
		outcomes.push((await reading.doc(OwnerEvidence)) === undefined ? "absent" : "made");
		return (await reading.doc(Teams))?.preview?.on === true ? 4 : undefined;
	};
	assert.deepEqual(await listed(guarded, "an owner that tries each"), whole, "its own card and the next owner's, typed: the list's own read of the preview is as committed");
	assert.deepEqual(outcomes, [...tokens.map(() => NOT_EVIDENCE), "Owners' readings have begun: no document is opted in now.", NOT_EVIDENCE, "absent"]);
	assert.deepEqual([ran, given], [[], 0], "no getter or trap of a token refused ran");
	assert.deepEqual(optInRan, [], "nor of one refused at load");
	step("an owner reads only a token opted in, by its identity: a getter, a proxy, a forged version or a copy by name is refused, running nothing of it");

	for (const [name, token] of tokens) {
		const unguarded = async (reading: CommittedEvidence) => {
			await reading.doc(token as never);
			return 4;
		};
		assert.deepEqual(await listed(unguarded, name), [[removal, 7, "Card"]], `${name}: the owner that read it shows nothing; the next reads as committed`);
	}
	assert.deepEqual([ran, given], [[], 0]);
	assert.equal(optIn(Teams), "opted in", "the same token again changes nothing");
	assert.equal(optIn(late), "Owners' readings have begun: no document is opted in now.");
	assert.deepEqual(await listed(async () => 4, "after"), whole);
	assert.deepEqual([...new Set(teamsVersions())], [Teams.definition.version], "pi2.teams is still stored at its own version");
	assert.equal((await read().snapshot(Teams, ctx))?.preview?.on, true, "and read with its own token as before");
	assert.ok(!storedKinds().some((kind) => kind.startsWith("test.")), "no document missing from the commit was made");
	assert.equal(await commit((tx) => tx.hasDoc(late)), false);
	step("an owner that fails on a refused token shows nothing of its own card, and the next owner and the list read as committed; nothing stored changes");
}));

// #1383, P5g-1f: the person's list reads what frames a waiting item (pi2.library, pi2.agents) and its asker's team
// (pi2.projects, pi2.teams) only where its own commit holds them, since `tx.doc` would make a missing one there and the
// commit would store it. With something waiting and its conversations or agents not recorded, the list fails before any
// owner or projector is asked, rather than frame it from nothing or list nothing. With no project or no team recorded,
// no asker is in a team and the preview is off, so the built-ins are framed exactly as the legacy routes frame them.
// Each step reads the documents from the store's SQLite file itself.
await test("the person's list, in SQLite: framing records missing from its commit are never made, and what they would frame fails it", async () => {
	// Once any store has had `pi2.teams`, as an earlier test's preview did, the teams' reads take it from a commit: so here too, whatever ran before.
	await withWakeStore(async ({ preview }) => { await preview(); });
	await withWakeStore(async ({ commit, read, preview }) => {
		const ctx = BACKGROUND_CONTEXT;
		definePersonOnlyKind("teamRule");
		const file = join(process.env.PI2_HOME!, "session.sqlite");
		const storedKinds = (): string[] => {
			const db = new DatabaseSync(file, { readOnly: true });
			try {
				return (db.prepare("SELECT DISTINCT kind FROM documents ORDER BY kind").all() as { kind: string }[]).map(({ kind }) => JSON.parse(kind) as string);
			} finally {
				db.close();
			}
		};
		const framing = ["pi2.library", "pi2.agents", "pi2.projects", "pi2.teams"];
		const framingStored = () => framing.filter((kind) => storedKinds().includes(kind));
		// The engine's own copies, kept as the store's records are put, so that the legacy routes frame from the same records.
		const records = { conversations: {} as Record<string, Meta>, agents: {} as Record<string, AgentProfile> };
		const waiting = new Inbox();
		const host = { inbox: waiting, conversations: () => records.conversations, features: [], working: () => false } as unknown as Host;
		const engine = { harness: read, context: () => ctx, library: () => ({ conversations: records.conversations }), agents: () => records.agents, broadcast() {}, log() {} } as unknown as Engine;
		const needsPart = needs(host, engine);
		waiting.onChange = () => needsPart.inboxChanged?.();
		await needsPart.start!();
		const asking = await commit(async (tx) => Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id));

		const asked: string[] = [];
		const owners = [{ kind: "teamRule", revisionIn: (_read: CommittedEvidence, given: { id: string }) => { asked.push(given.id); return 3; } }];
		const declared = [{ kind: "teamRule", fields: ["label"] }];
		const UNFRAMED = "What waits for you cannot be shown: its conversations or agents are not recorded.";
		const refused = async (why: string) => {
			const kinds = storedKinds();
			for (const scope of [undefined, projectId]) {
				asked.length = 0;
				const from = projectorCalls.length;
				const outcome = await humanNeedItems(declared, scope, owners as never).then(() => "listed", (error: Error) => error.message);
				assert.deepEqual(storedKinds(), kinds, `${why}: no document made by the list`);
				assert.equal(outcome, UNFRAMED, `${why}: refused, never an empty list`);
				assert.deepEqual([asked, projectorCalls.slice(from)], [[], []], `${why}: no owner or projector asked`);
			}
		};
		const listed = async (why: string) => {
			const kinds = storedKinds();
			asked.length = 0;
			const from = projectorCalls.length;
			const rows = (await humanNeedItems(declared, undefined, owners as never)) as unknown as Record<string, unknown>[];
			const seen = { asked: [...asked], projected: projectorCalls.slice(from) };
			assert.deepEqual(storedKinds(), kinds, `${why}: no document made by the list`);
			return { rows, ...seen };
		};

		const approval = waiting.ask({ id: "1383-f", kind: "approval", conversationId: asking, callId: "call-1383-f", tool: "bash", arguments: { command: "make" }, question: null, createdAt: 40 }, api, ctx);
		assert.deepEqual([storedKinds().includes("pi2.needs"), framingStored()], [false, []], "an approval waits in a store with no Needs and no framing records");
		await refused("an approval whose conversation is not recorded");
		assert.deepEqual([storedKinds().includes("pi2.needs"), framingStored()], [false, []], "no Needs and no framing record made");
		step("an approval waiting with no conversations recorded fails the list, which makes no document");

		await commit(async (tx) => {
			const doc = await needsIn(tx);
			doc.items.n1 = { kind: "question", id: "n1", projectId, conversationId: asking, callId: null, createdAt: 50, question: "Asked here?" };
			doc.registeredItems = { n2: { kind: "teamRule", id: "n2", projectId, conversationId: asking, callId: null, createdAt: 60, data: { label: "Card" } } as never };
			doc.next = 3;
		});
		await until("Needs read back", () => registeredNeedItems().length === 1 && needItems().length === 2);
		assert.deepEqual(framingStored(), [], "Needs alone is stored");
		await refused("cards with no conversations or agents recorded");
		assert.deepEqual(framingStored(), []);

		await commit(async (tx) => { (await tx.doc(Library)).conversations[asking] = meta("Asked here", { projectId, agentId: orchestratorAgent }); });
		records.conversations = (await read().snapshot(Library, ctx))!.conversations;
		assert.deepEqual(framingStored(), ["pi2.library"]);
		await refused("cards with their conversations recorded and no agents");
		assert.deepEqual(framingStored(), ["pi2.library"], "no agents, projects or teams made");
		assert.deepEqual(needItems().map(({ id }) => id), ["1383-f", "n1"], "the legacy route lists the built-ins as before");
		step("cards waiting with their conversations or agents not recorded fail the list before any owner or projector is asked, and nothing is made");

		const profile = { id: orchestratorAgent, name: "Top agent", projectId, description: "", color: "blue", model: null, thinkingLevel: null, instructions: "", access: "ask", cwd: null, delegates: [], maxTurns: null, createdAt: 1 } as unknown as AgentProfile;
		await commit(async (tx) => { (await tx.doc(Agents)).agents[orchestratorAgent] = profile; });
		records.agents = (await read().snapshot(Agents, ctx))!.agents;
		const frame = { projectId, conversationId: asking, rootConversationId: asking, title: "Asked here", rootTitle: "Asked here", agentId: orchestratorAgent, agentName: "Top agent" };
		const statusOnly = { id: "n2", ...frame, blocking: false, createdAt: 60, kind: "teamRule", revision: 3 };
		const framedAsBefore = async (why: string, card: Record<string, unknown>, projected: string[], legacy: readonly unknown[]) => {
			const { rows, ...seen } = await listed(why);
			assert.deepEqual(rows.slice(0, 2), legacy, `${why}: the built-ins exactly as the legacy route frames them`);
			assert.deepEqual(rows.slice(2), [card], `${why}: the card`);
			assert.deepEqual(seen, { asked: ["n2"], projected }, `${why}: its owner asked once`);
			assert.equal(JSON.stringify(rows).includes("askedIn"), false, `${why}: no asker is in a team`);
		};
		await framedAsBefore("with no project or team recorded", statusOnly, [], needItems());
		assert.deepEqual(framingStored(), ["pi2.library", "pi2.agents"], "no project or team record made");

		await commit(async (tx) => { (await tx.doc(Projects)).projects[projectId] = project(projectId, { orchestratorId: orchestratorAgent, conversation: asking }); });
		await framedAsBefore("with a project and no team recorded", statusOnly, [], needItems());
		assert.deepEqual(framingStored(), ["pi2.library", "pi2.agents", "pi2.projects"], "no team record made");
		step("with no project or no team recorded, the built-ins are framed as before, the card is status-only, and neither record is made");

		await preview();
		assert.deepEqual(framingStored(), framing);
		// Typed with the preview on, attributed as the test projection attributes it.
		await framedAsBefore("with every record", { ...statusOnly, agentId: "projected-agent", label: "Card" }, ["teamRule"], (await teamsNeedItems()).items);
		step("with every record there, the list frames as the legacy route does and makes nothing");

		assert.ok(waiting.answer("1383-f", "deny"));
		assert.equal(await approval, "deny");
	});
});

// An excluded waiting proposal must not become visible by passing its origin to a new plan item.
await test("plan origin inheritance uses the same waiting evidence as private reads, in SQLite", async (t) => {
	const builtin = (id: string, conversationId: number) => ({ kind: "question" as const, id, projectId, conversationId, callId: null, createdAt: 1, question: "Q?" });
	const damage: Record<string, (doc: NeedsDoc, id: string, conversationId: number) => void> = {
		"registered alias claiming the requested primary id": (doc, id) => {
			doc.registeredItems![`${id}-alias`] = JSON.parse(JSON.stringify(doc.registeredItems![id]));
		},
		"built-in key collision": (doc, id, conversationId) => { doc.items[id] = builtin(id, conversationId); },
		"built-in alias claiming the requested primary id": (doc, id, conversationId) => { doc.items.n999 = builtin(id, conversationId); },
		"conflicting provenance beside the card origin": (doc, id) => { Object.assign(doc.origins![id]!, { asked: "needs_you" }); },
		"extra field inside the card origin": (doc, id) => { Object.assign(doc.origins![id]!.card!, { proposal: "n999" }); },
		"invalid stored proposal time": (doc, id) => { doc.registeredItems![id]!.createdAt = "soon" as never; },
	};
	for (const [name, corrupt] of Object.entries(damage)) await t.test(name, () => withWakeStore(async ({ commit, preview, restart }) => {
		const ids = await commit(projectIn);
		await commit((tx) => putTeam(tx, teamFixture(ids)));
		await preview();
		for (const kind of personOnlyKinds) definePersonOnlyKind(kind);
		const origin: CardOrigin = { projectId, team, by: { agentId: lead, conversationId: ids.current } };
		const put = (kind: string, createdAt: number, from: TeamCardOrigin) => commit(async (tx) => {
			const { id } = await putTeamNeed(tx, { kind, projectId, conversationId: ids.root, callId: null, createdAt, data: { label: "Card" } } as never, from);
			return { id, kind };
		});
		const good = await put("teamSettings", 20, origin);
		const goodItem = await put("teamPlanItem", 30, { proposal: good.id });
		const source = await put("teamLead", 10, origin);
		await commit(async (tx) => corrupt(await needsIn(tx), source.id, ids.root));
		const plan = await put("teamPlanItem", 15, { proposal: source.id });
		await restart();
		const found = await commit(async (tx) => ({
			stored: JSON.parse(JSON.stringify((await needsIn(tx)).origins ?? {})) as NeedsDoc["origins"],
			sourceReadable: (await personOnlyCardFactsIn(tx, projectId, source.id)) !== undefined,
			rows: await personOnlyCardsIn(tx, ids.root),
			cut: await personOnlyCardsIn(tx, ids.root, 1),
			counts: [...(await personOnlyCardCountsIn(tx, ids.root))],
		}));
		assert.deepEqual({ ...found, stored: [found.stored?.[goodItem.id], found.stored?.[plan.id]] }, {
			stored: [{ card: origin }, undefined], sourceReadable: false,
			rows: { rows: [good, goodItem], more: 0 }, cut: { rows: [good], more: 1 }, counts: [[team, 2]],
		});
	}));
});

// The reader's side of 15.4's filter (#1383, part C1), from what is committed: built in a commit, whose transaction is the
// read token, and given with synthetic cards of that same commit to needstree.ts's filter. No model read calls either yet,
// and no card's facts are built here.
await test("a person-only card's reader, in SQLite: the exact current lead or orchestrator, in the commit it reads", () => withWakeStore(async ({ commit, preview }) => {
	const ids = await commit(projectIn);
	const { root, earlier, current: web, other: apiLead } = ids;
	const made = await commit(async (tx) => {
		await putTeam(tx, teamFixture(ids));
		await putTeam(tx, { ...otherTeamFixture(ids), above: team });
		const { agents } = await tx.doc(Agents);
		agents.forge = { ...agents[lead]!, id: "forge", name: "Forge" };
		await putMember(tx, projectId, "forge", team);
		const chat = async (extra: Partial<Meta>) => {
			const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			(await tx.doc(Library)).conversations[id] = meta("Chat", { projectId, ...extra });
			return id;
		};
		return {
			sub: await chat({ agentId: "forge", parent: web }), earlierSub: await chat({ agentId: "forge", parent: earlier }),
			own: await chat({ agentId: lead }), topOwn: await chat({ agentId: orchestratorAgent }),
			version: await chat({ agentId: lead, parent: web, version: true }),
		};
	});
	const lookOver = new Set<number>();
	wireRetainedLookOver((id) => lookOver.has(id));
	// A reader as its facts are, with whether its token is the commit it was read in.
	const readersIn = async (tx: Tx, conversations: readonly number[]) => {
		const found = [];
		for (const id of conversations) {
			const reader = await personOnlyReaderIn(tx, id);
			found.push(reader && { ...reader, read: reader.read === tx });
		}
		return found;
	};
	const leads = [root, web, apiLead];
	assert.deepEqual(await commit((tx) => readersIn(tx, leads)), [undefined, undefined, undefined], "nothing with the preview off");
	await preview();

	const facts = { read: true, projectId, on: true, current: true, watcher: false };
	const baseline = [
		{ ...facts, team: null, agentId: orchestratorAgent, conversationId: root, chain: [root], earlier: [] },
		{ ...facts, team, agentId: lead, conversationId: web, chain: [web], earlier: [earlier] },
		{ ...facts, team: otherTeam, agentId: otherLead, conversationId: apiLead, chain: [apiLead], earlier: [] },
	];
	assert.deepEqual(await commit((tx) => readersIn(tx, leads)), baseline);
	const others = [earlier, made.sub, made.earlierSub, made.own, made.topOwn, made.version, 99_999, 0, -1, 1.5, Number.NaN];
	assert.deepEqual(await commit((tx) => readersIn(tx, others)), others.map(() => undefined));
	await commit(async (tx) => {
		(await tx.doc(Teams)).projects[projectId]!.answerQuestions = true;
		for (const one of [team, otherTeam]) (await tx.doc(Teams)).projects[projectId]!.teams[one]!.withoutAsking.answerQuestions = true;
	});
	assert.deepEqual(await commit((tx) => readersIn(tx, leads)), baseline, "answering for the person is not what a lead sees");
	step("the orchestrator's and each lead's current conversation read as themselves; an earlier one, a sub-chat or another gives nothing");

	// A change in the commit that reads, rolled back after: what it takes away gives nothing, and the rest is as it was.
	const changed = async (name: string, change: (tx: Tx) => unknown, gone: readonly number[]) => {
		let found: unknown[] = [];
		await assert.rejects(commit(async (tx) => {
			await change(tx);
			found = await readersIn(tx, leads);
			throw new Error("rolled back");
		}), { message: "rolled back" });
		assert.deepEqual(found, leads.map((id, i) => gone.includes(id) ? undefined : baseline[i]), name);
	};
	const tree = async (tx: Tx) => (await tx.doc(Teams)).projects[projectId]!;
	const library = async (tx: Tx) => (await tx.doc(Library)).conversations;
	const theProject = async (tx: Tx) => (await tx.doc(Projects)).projects[projectId]!;
	await changed("preview off", async (tx) => { (await tx.doc(Teams)).preview!.on = false; }, leads);
	await changed("its team removed", async (tx) => { (await tree(tx)).teams[team]!.removedAt = 5; }, leads);
	await changed("the team under removed", async (tx) => { (await tree(tx)).teams[otherTeam]!.removedAt = 5; }, [apiLead]);
	await changed("its agent removed", async (tx) => { (await tx.doc(Agents)).agents[lead]!.removedAt = 5; }, [web]);
	await changed("another lead named", async (tx) => { (await tree(tx)).teams[team]!.lead = "forge"; }, [web]);
	await changed("its agent placed elsewhere", async (tx) => { (await tree(tx)).members[lead] = otherTeam; }, [web]);
	await changed("the orchestrator placed in a team", async (tx) => { (await tree(tx)).members[orchestratorAgent] = team; }, [root]);
	await changed("pinned to another team", async (tx) => { (await tree(tx)).conversationTeams = { [web]: otherTeam, [root]: team }; }, [web, root]);
	await changed("named by a second record", async (tx) => {
		const { teams } = await tree(tx);
		teams["t-kept"] = { ...teams[team]!, id: "t-kept", earlier: [], removedAt: 5 };
	}, [web]);
	await changed("unreadable", async (tx) => { (await tree(tx)).members = "damaged" as never; }, leads);
	await changed("project archived", async (tx) => { (await theProject(tx)).archivedAt = 5; }, leads);
	await changed("project deleted", async (tx) => { (await theProject(tx)).deletedAt = 5; }, leads);
	await changed("outside text", async (tx) => { (await tree(tx)).teams[team]!.outsideTextIn = [web]; }, [web]);
	for (const [field, value] of [["archivedAt", 5], ["deleted", true], ["parent", root], ["version", true], ["chat", true], ["sideChat", { projectId }]] as const) {
		await changed(field, async (tx) => { Object.assign((await library(tx))[web]!, { [field]: value }); }, [web]);
	}
	await changed("its conversation gone", async (tx) => { delete (await library(tx))[web]; }, [web]);
	for (const [one, gone] of [[team, web], [otherTeam, apiLead], [projectId, root]] as const) {
		watcher = one;
		await changed(`watcher ${one}`, () => undefined, [gone]);
	}
	watcher = undefined;
	lookOver.add(web);
	await changed("a look-over", () => undefined, [web]);
	lookOver.clear();
	assert.deepEqual(await commit((tx) => readersIn(tx, leads)), baseline, "each change was rolled back");
	step("preview, team, agent, placement, readable records, project, conversation, watcher and look-over: each must hold");

	// Synthetic cards, as part B takes them: for the team directly under the top, and for the one under that.
	const card = (id: string, path: string[], by: CardOrigin["by"], chain?: number[]): Omit<PersonOnlyCardFacts, "read"> => ({
		id, kind: "teamLead", projectId, pending: true, origin: { projectId, team: path.at(-1)!, by }, target: { projectId, path },
		proposer: "agentId" in by ? { projectId, agentId: by.agentId, chain: chain! } : undefined,
	});
	const proposed = (id: string, path: string[], agentId: string, chain: number[]) => card(id, path, { agentId, conversationId: chain[0]! }, chain);
	const cards = [
		card("n1", [team], { person: true }),
		proposed("n2", [team], lead, [web]),
		proposed("n3", [team], orchestratorAgent, [made.topOwn]),
		card("n4", [team, otherTeam], { person: true }),
		proposed("n5", [team, otherTeam], otherLead, [apiLead]),
		proposed("n6", [team, otherTeam], lead, [made.own]),
		proposed("n7", [team, otherTeam], "forge", [made.earlierSub, earlier]),
		proposed("n8", [team, otherTeam], "forge", [made.sub, web]),
	];
	const shownTo = (conversation: number) => commit(async (tx) => {
		const reader = await personOnlyReaderIn(tx, conversation);
		return reader && personOnlyCardsFor(cards.map((one) => ({ ...one, read: tx })), reader).map(({ id }) => id);
	});
	assert.deepEqual(await shownTo(root), ["n1", "n2"], "the orchestrator: not its own agent's proposal");
	assert.deepEqual(await shownTo(web), ["n4", "n5"], "the lead: not its agent's, nor a sub-chat of its current or earlier conversation's");
	assert.deepEqual(await shownTo(apiLead), [], "nothing for a team not directly under it");
	for (const one of [earlier, made.sub, made.own]) assert.equal(await shownTo(one), undefined);
	const stale = (await commit((tx) => personOnlyReaderIn(tx, web)))!;
	assert.equal(await commit((tx) => personOnlyCardFor({ ...cards[3]!, read: tx }, stale)), undefined, "a reader of another commit sees nothing");
	step("with part B: shown to the lead directly above, never to the proposer's agent or a run speaking as it");

	// Start fresh: the lead's place moves to another conversation, and the one before is earlier.
	await commit(async (tx) => Object.assign((await tree(tx)).teams[team]!, { conversation: made.own, earlier: [earlier, web] }));
	assert.deepEqual(await commit((tx) => readersIn(tx, [web, made.own])),
		[undefined, { ...baseline[1], conversationId: made.own, chain: [made.own], earlier: [earlier, web] }], "never the current one in an earlier one's place");
	assert.equal(await shownTo(web), undefined);
	assert.deepEqual(await shownTo(made.own), ["n4", "n5"], "a sub-chat of what is now earlier still speaks as the lead");
	step("after Start fresh the new conversation reads, with the one before among its earlier ones; the one before reads nothing");
}));

// The card's side of 15.4's filter (#1383, part C2): its facts built in the commit that reads, from the card stored under
// its id and the origin its owner gave, never its payload or frame, and given with C1's reader to part B. No list, count
// or model read uses them yet.
await test("a person-only card's facts, in SQLite: its committed origin, resolved whole in the commit that reads", () => withWakeStore(async ({ commit, read, preview }) => {
	const ctx = BACKGROUND_CONTEXT;
	const ids = await commit(projectIn);
	const { root, earlier, current: web, other: apiLead } = ids;
	const made = await commit(async (tx) => {
		await putTeam(tx, teamFixture(ids));
		await putTeam(tx, { ...otherTeamFixture(ids), above: team });
		const { agents } = await tx.doc(Agents);
		agents.forge = { ...agents[lead]!, id: "forge", name: "Forge" };
		await putMember(tx, projectId, "forge", team);
		const chat = async (extra: Partial<Meta>) => {
			const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			(await tx.doc(Library)).conversations[id] = meta("Chat", { projectId, ...extra });
			return id;
		};
		return { sub: await chat({ agentId: "forge", parent: web }), earlierSub: await chat({ agentId: "forge", parent: earlier }), topOwn: await chat({ agentId: orchestratorAgent }) };
	});
	await preview();
	for (const kind of personOnlyKinds) definePersonOnlyKind(kind);
	// Every frame names the other lead's conversation, and every payload a proposer of its own: neither is an origin.
	const payload = { label: "Card", proposer: { team: otherTeam, agentId: otherLead, conversationId: apiLead } };
	const put = (kind: string, origin?: TeamCardOrigin) => commit(async (tx) =>
		(await putTeamNeed(tx, { kind, projectId, conversationId: apiLead, callId: null, createdAt: 60, data: payload } as never, origin)).id);
	const from = (target: string, by: CardOrigin["by"]): CardOrigin => ({ projectId, team: target, by });
	const agent = (agentId: string, conversationId: number) => ({ agentId, conversationId });
	const origins = {
		person: from(team, { person: true }), lead: from(team, agent(lead, web)), top: from(team, agent(orchestratorAgent, made.topOwn)),
		nestedPerson: from(otherTeam, { person: true }), other: from(otherTeam, agent(otherLead, apiLead)),
		sub: from(otherTeam, agent("forge", made.sub)), earlierSub: from(otherTeam, agent("forge", made.earlierSub)), atTop: from(projectId, { person: true }),
	};
	const n = {
		person: await put("teamLead", origins.person), lead: await put("teamLead", origins.lead), top: await put("teamSettings", origins.top),
		nestedPerson: await put("teamRemoval", origins.nestedPerson), other: await put("teamSettings", origins.other),
		sub: await put("teamLead", origins.sub), earlierSub: await put("teamRule", origins.earlierSub), atTop: await put("lookOver", origins.atTop),
		missing: await put("teamLead"),
	};
	const item = await put("teamPlanItem", { proposal: n.other }), subItem = await put("commandCheck", { proposal: n.sub });
	const all = [...Object.values(n), item, subItem];
	const before = JSON.stringify(await read().snapshot(Needs, ctx));

	// Facts as built, with whether their token is the commit they were read in.
	const factsIn = async (tx: Tx, id: string, project: string = projectId) => {
		const facts = await personOnlyCardFactsIn(tx, project, id);
		return facts && { ...facts, read: facts.read === tx };
	};
	const facts = (id: string, kind: string, origin: CardOrigin, path: string[], chain?: number[]) => ({
		read: true, id, kind, projectId, pending: true, origin, target: { projectId, path },
		proposer: "agentId" in origin.by ? { projectId, agentId: origin.by.agentId, chain: chain! } : undefined,
	});
	const expected = [
		facts(n.person, "teamLead", origins.person, [team]),
		facts(n.lead, "teamLead", origins.lead, [team], [web]),
		facts(n.top, "teamSettings", origins.top, [team], [made.topOwn]),
		facts(n.nestedPerson, "teamRemoval", origins.nestedPerson, [team, otherTeam]),
		facts(n.other, "teamSettings", origins.other, [team, otherTeam], [apiLead]),
		facts(n.sub, "teamLead", origins.sub, [team, otherTeam], [made.sub, web]),
		facts(n.earlierSub, "teamRule", origins.earlierSub, [team, otherTeam], [made.earlierSub, earlier]),
		facts(n.atTop, "lookOver", origins.atTop, []),
		undefined,
		facts(item, "teamPlanItem", origins.other, [team, otherTeam], [apiLead]),
		facts(subItem, "commandCheck", origins.sub, [team, otherTeam], [made.sub, web]),
	];
	const everyIn = async (tx: Tx) => {
		const found = [];
		for (const id of all) found.push(await factsIn(tx, id));
		return found;
	};
	assert.deepEqual(await commit(everyIn), expected);
	assert.doesNotMatch(JSON.stringify(await commit(everyIn)), /Card|label|data|createdAt|callId/, "no payload or frame in the facts");
	for (const [id, project] of [["", projectId], ["n0", projectId], ["x1", projectId], ["n999", projectId], [n.person, "p-elsewhere"], [n.person, ""], [5, projectId]] as const) {
		assert.equal(await commit((tx) => factsIn(tx, id as never, project)), undefined, `${id} in ${project}`);
	}
	step("a waiting card's facts are its own or its proposal's origin, its live path from the top and its proposer's whole lineage");

	// With C1's reader and part B, in one commit.
	const shownTo = (conversation: number) => commit(async (tx) => {
		const reader = await personOnlyReaderIn(tx, conversation);
		const cards: PersonOnlyCardFacts[] = [];
		for (const id of all) {
			const one = await personOnlyCardFactsIn(tx, projectId, id);
			if (one !== undefined) cards.push(one);
		}
		return reader && personOnlyCardsFor(cards, reader);
	});
	const rows = (...given: [string, string][]) => given.map(([id, kind]) => ({ id, kind }));
	assert.deepEqual(await shownTo(root), rows([n.person, "teamLead"], [n.lead, "teamLead"]), "the orchestrator: not its own agent's, nor one for the top");
	assert.deepEqual(await shownTo(web), rows([n.nestedPerson, "teamRemoval"], [n.other, "teamSettings"], [item, "teamPlanItem"]),
		"the lead above: not a sub-chat of its current or earlier conversation's, nor a plan's item inheriting one");
	assert.deepEqual(await shownTo(apiLead), [], "the card's own team's lead sees none");
	const stale = (await commit((tx) => personOnlyCardFactsIn(tx, projectId, n.nestedPerson)))!;
	assert.equal(await commit(async (tx) => personOnlyCardFor(stale, (await personOnlyReaderIn(tx, web))!)), undefined, "facts of another commit show nothing");
	step("with C1 and part B: the person's and other agents' cards to the lead directly above, never the proposer's own");

	// A change in the commit that reads, rolled back after: what it breaks gives nothing, and the rest is as it was.
	const resolved = all.filter((_, i) => expected[i] !== undefined);
	const nested = [n.nestedPerson, n.other, n.sub, n.earlierSub, item, subItem];
	const changed = async (name: string, change: (tx: Tx) => unknown, gone: readonly string[]) => {
		let found: unknown[] = [];
		await assert.rejects(commit(async (tx) => {
			await change(tx);
			found = await everyIn(tx);
			throw new Error("rolled back");
		}), { message: "rolled back" });
		assert.deepEqual(found, all.map((id, i) => gone.includes(id) ? undefined : expected[i]), name);
	};
	const stored = async (tx: Tx) => await needsIn(tx);
	const tree = async (tx: Tx) => (await tx.doc(Teams)).projects[projectId]!;
	const library = async (tx: Tx) => (await tx.doc(Library)).conversations;
	const agents = async (tx: Tx) => (await tx.doc(Agents)).agents;
	await changed("frame and payload", async (tx) => {
		for (const id of all) Object.assign((await stored(tx)).registeredItems![id]!, { conversationId: root, data: { proposer: origins.top } });
	}, []);
	await changed("another field beside the origin", async (tx) => { Object.assign((await stored(tx)).origins![n.lead]!, { asked: "needs_you" }); }, [n.lead]);
	await changed("another field in the origin", async (tx) => { Object.assign((await stored(tx)).origins![n.lead]!.card!, { name: "x" }); }, [n.lead]);
	await changed("a person's origin in another form", async (tx) => { (await stored(tx)).origins![n.person]!.card!.by = { person: true, agentId: lead } as never; }, [n.person]);
	await changed("an origin of another project", async (tx) => { (await stored(tx)).origins![n.lead]!.card!.projectId = "p-elsewhere"; }, [n.lead]);
	await changed("origins unreadable", async (tx) => { (await stored(tx)).origins = "damaged" as never; }, resolved);
	await changed("a card under another id", async (tx) => { (await stored(tx)).registeredItems![n.lead]!.id = "n999"; }, [n.lead]);
	await changed("a card of another project", async (tx) => { (await stored(tx)).registeredItems![n.lead]!.projectId = "p-elsewhere"; }, [n.lead]);
	await changed("a card of another kind", async (tx) => { (await stored(tx)).registeredItems![n.lead]!.kind = TEST_KIND as never; }, [n.lead]);
	await changed("its id among the built-in cards too", async (tx) => {
		(await stored(tx)).items[n.lead] = { kind: "question", id: n.lead, projectId, conversationId: root, callId: null, createdAt: 1, question: "Q?" };
	}, [n.lead]);
	await changed("its proposal withdrawn", (tx) => withdrawNeed(tx, n.other), [n.other]);
	await changed("its team removed", async (tx) => { (await tree(tx)).teams[otherTeam]!.removedAt = 5; }, nested);
	await changed("a team above removed", async (tx) => { (await tree(tx)).teams[team]!.removedAt = 5; }, all.filter((id) => id !== n.atTop));
	await changed("a loop above", async (tx) => { (await tree(tx)).teams[team]!.above = otherTeam; }, all.filter((id) => id !== n.atTop));
	await changed("a team kept as another project's", async (tx) => { (await tree(tx)).teams[otherTeam]!.projectId = "p-elsewhere"; }, nested);
	await changed("the tree unreadable", async (tx) => { (await tree(tx)).members = "damaged" as never; }, resolved);
	await changed("the project deleted", async (tx) => { (await tx.doc(Projects)).projects[projectId]!.deletedAt = 5; }, resolved);
	await changed("its conversation deleted", async (tx) => { (await library(tx))[made.sub]!.deleted = true; }, [n.sub, subItem]);
	await changed("one above it deleted", async (tx) => { (await library(tx))[web]!.deleted = true; }, [n.lead, n.sub, subItem]);
	await changed("one above it deleted, as before the archive", async (tx) => { (await library(tx))[earlier]!.archived = true; }, [n.earlierSub]);
	await changed("one above it gone", async (tx) => { delete (await library(tx))[earlier]; }, [n.earlierSub]);
	await changed("a loop of parents", async (tx) => { (await library(tx))[web]!.parent = made.sub; }, [n.lead, n.sub, subItem]);
	await changed("a parent that is no conversation", async (tx) => { (await library(tx))[web]!.parent = "x" as never; }, [n.lead, n.sub, subItem]);
	await changed("a conversation of another project", async (tx) => { (await library(tx))[apiLead]!.projectId = "p-elsewhere"; }, [n.other, item]);
	await changed("it runs as another agent", async (tx) => { (await library(tx))[made.topOwn]!.agentId = lead; }, [n.top]);
	await changed("its agent removed", async (tx) => { (await agents(tx)).forge!.removedAt = 5; }, [n.sub, n.earlierSub, subItem]);
	await changed("its agent of another project", async (tx) => { (await agents(tx))[otherLead]!.projectId = "p-elsewhere"; }, [n.other, item]);
	await changed("its conversation archived", async (tx) => { (await library(tx))[made.sub]!.archivedAt = 5; }, []);
	assert.deepEqual(await commit(everyIn), expected, "each change was rolled back");
	step("conflicting, damaged, removed, deleted, looping, cross-project or incomplete records give nothing, never facts in part");

	// A second project, its entry kept before or after this one's: its own team changes nothing, and a team id also kept
	// under it, whichever entry comes first, proves neither the card's team nor a reader's.
	const otherProject = "p-other-test", unrelated = "t-00000000-0000-0000-0000-000000000009";
	await commit(async (tx) => {
		const conversation = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
		(await library(tx))[conversation] = meta("Other project", { projectId: otherProject, agentId: "other-project-top" });
		const { projects } = await tx.doc(Projects);
		projects[otherProject] = { ...JSON.parse(JSON.stringify(projects[projectId])), id: otherProject, orchestratorId: "other-project-top", conversation };
	});
	// Only the id is shared: the record under the other project has a lead and a place of its own.
	const keptThere = (id: string) => ({ ...teamFixture(ids), id, projectId: otherProject, above: otherProject, lead: "other-project-lead", conversation: null, earlier: [] });
	const arrange = (otherFirst: boolean, kept: readonly string[]) => commit(async (tx) => {
		const doc = await tx.doc(Teams);
		const ours = JSON.parse(JSON.stringify(doc.projects[projectId]));
		const entry = { teams: Object.fromEntries(kept.map((id) => [id, keptThere(id)])), members: {} };
		doc.projects = (kept.length === 0 ? { [projectId]: ours } : otherFirst ? { [otherProject]: entry, [projectId]: ours } : { [projectId]: ours, [otherProject]: entry }) as never;
	});
	const leads = [root, web, apiLead];
	const readersIn = async (tx: Tx) => {
		const found = [];
		for (const one of leads) found.push((await personOnlyReaderIn(tx, one)) !== undefined);
		return found;
	};
	assert.deepEqual(await commit(readersIn), [true, true, true]);
	for (const otherFirst of [true, false]) {
		for (const [kept, gone, readersGone] of [
			[[unrelated], [], []],
			[[unrelated, team], all.filter((id) => id !== n.atTop), [web, apiLead]],
			[[otherTeam], nested, [apiLead]],
		] as const) {
			await arrange(otherFirst, kept);
			const name = `${kept.join(", ")} also kept under the other project, ${otherFirst ? "before" : "after"} this one`;
			const entries = await commit(async (tx) => Object.keys((await tx.doc(Teams)).projects));
			assert.deepEqual(entries, otherFirst ? [otherProject, projectId] : [projectId, otherProject], `${name}: kept in that order`);
			assert.deepEqual(await commit(everyIn), all.map((id, i) => (gone as readonly string[]).includes(id) ? undefined : expected[i]), name);
			assert.deepEqual(await commit(readersIn), leads.map((one) => !(readersGone as readonly number[]).includes(one)), name);
		}
	}
	await arrange(false, []);
	assert.deepEqual(await commit(everyIn), expected, "as before once only this project's entry is kept");
	assert.deepEqual(await commit(readersIn), [true, true, true]);
	step("a team id also kept under another project, before or after this one's, gives nothing; another project's own team changes nothing");

	// Not an answer's authority, and nothing stored or projected changes.
	await commit(async (tx) => {
		const teamsDoc = (await tx.doc(Teams)).projects[projectId]!;
		teamsDoc.answerQuestions = true;
		for (const one of [team, otherTeam]) teamsDoc.teams[one]!.withoutAsking.answerQuestions = true;
	});
	const after = JSON.stringify(await read().snapshot(Needs, ctx));
	assert.equal(after, before, "reading facts stores nothing");
	for (const [conversation, id, kind] of [[root, n.person, "teamLead"], [web, n.nestedPerson, "teamRemoval"], [web, item, "teamPlanItem"]] as const) {
		const [refusal, need] = await commit(async (tx) => {
			assert.ok(await personOnlyCardFactsIn(tx, projectId, id));
			const need = await leadNeedIn(tx, id);
			return [leadNeedRefusal(id, await leadAnswerSiteIn(tx, conversation), need), need] as const;
		});
		assert.equal(refusal, `${id} is a ${kind} fixture: only the person answers it.`);
		assert.doesNotMatch(JSON.stringify(need), /"card"|origin|"by"|"person"/);
	}
	step("a lead shown a card still cannot answer it, and its lead facts and stored cards are as they were");
}));

// The filtered read of 15.4 (#1383, part C3): given only the transaction and the reading conversation, its reader proved,
// its project's cards' facts built in that same commit and filtered before anything is sorted, cut or counted. No model
// read calls it yet.
await test("a person-only card list, in SQLite: what the reading lead may see, filtered before it is sorted, cut or counted", () => withWakeStore(async ({ commit, read, preview }) => {
	const ctx = BACKGROUND_CONTEXT;
	const ids = await commit(projectIn);
	const { root, earlier, current: web, other: apiLead } = ids;
	const made = await commit(async (tx) => {
		await putTeam(tx, teamFixture(ids));
		await putTeam(tx, { ...otherTeamFixture(ids), above: team });
		const { agents } = await tx.doc(Agents);
		agents.forge = { ...agents[lead]!, id: "forge", name: "Forge" };
		await putMember(tx, projectId, "forge", team);
		const chat = async (extra: Partial<Meta>) => {
			const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			(await tx.doc(Library)).conversations[id] = meta("Chat", { projectId, ...extra });
			return id;
		};
		return {
			sub: await chat({ agentId: "forge", parent: web }), earlierSub: await chat({ agentId: "forge", parent: earlier }),
			nestedSub: await chat({ agentId: "forge", parent: apiLead }), topOwn: await chat({ agentId: orchestratorAgent }),
		};
	});
	const none = { rows: [], more: 0 };
	const listsIn = async (tx: Tx, conversations: readonly number[] = [root, web], limit?: number) => {
		const found = [];
		for (const one of conversations) found.push(await personOnlyCardsIn(tx, one, limit));
		return found;
	};
	assert.equal(await read().snapshot(Needs, ctx), undefined, "a fresh store has no Needs");
	assert.deepEqual(await commit((tx) => listsIn(tx)), [none, none], "nothing with the preview off");
	assert.equal(await read().snapshot(Needs, ctx), undefined, "and with no reader proved, Needs is not read");
	await preview();
	assert.deepEqual(await commit((tx) => listsIn(tx)), [none, none], "nothing stored, nothing shown");
	assert.equal(await read().snapshot(Needs, ctx), undefined, "a proved reader finds no Needs and leaves it absent");

	for (const kind of personOnlyKinds) definePersonOnlyKind(kind);
	const otherProject = "p-other-list";
	const otherTop = await commit(async (tx) => {
		const conversation = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
		(await tx.doc(Library)).conversations[conversation] = meta("Other project", { projectId: otherProject, agentId: "other-project-top" });
		const { projects } = await tx.doc(Projects);
		projects[otherProject] = { ...JSON.parse(JSON.stringify(projects[projectId])), id: otherProject, orchestratorId: "other-project-top", conversation };
		return conversation;
	});
	// Every frame names the other lead's conversation, and every payload a proposer of its own: neither is an origin.
	const payload = { label: "Card", proposer: { team: otherTeam, agentId: otherLead, conversationId: apiLead } };
	const put = (kind: string, createdAt: unknown, origin?: TeamCardOrigin, project = projectId) => commit(async (tx) =>
		(await putTeamNeed(tx, { kind, projectId: project, conversationId: apiLead, callId: null, createdAt, data: payload } as never, origin)).id);
	const from = (target: string, by: CardOrigin["by"]): CardOrigin => ({ projectId, team: target, by });
	const agent = (agentId: string, conversationId: number) => ({ agentId, conversationId });
	const person = { person: true } as const;
	// Left out for the lead, by who proposed them or by what they lack, put first, with ids below the ones shown.
	const self = await put("teamSettings", 10, from(otherTeam, agent(lead, web)));
	const selfSub = await put("teamLead", 10, from(otherTeam, agent("forge", made.sub)));
	const earlierSub = await put("teamRule", 10, from(otherTeam, agent("forge", made.earlierSub)));
	const missing = await put("teamLead", 10);
	const topSelf = await put("teamSettings", 10, from(team, agent(orchestratorAgent, made.topOwn)));
	const atTop = await put("lookOver", 10, from(projectId, person));
	const selfItem = await put("teamPlanItem", 10, { proposal: self });
	const missingItem = await put("commandCheck", 10, { proposal: missing });
	// Shown: two at one time, whose ids order by number (n9 before n10), not as text.
	const nested = await put("teamRemoval", 60, from(otherTeam, person));
	const other = await put("teamSettings", 60, from(otherTeam, agent(otherLead, apiLead)));
	assert.deepEqual([nested, other], ["n9", "n10"]);
	const nestedSub = await put("teamRule", 50, from(otherTeam, agent("forge", made.nestedSub)));
	const item = await put("teamPlanItem", 90, { proposal: other });
	const byPerson = await put("teamLead", 80, from(team, person));
	const byLead = await put("teamSettings", 70, from(team, agent(lead, web)));
	// Malformed: an origin in another form, and a card whose time is not one.
	const damaged = await put("teamLead", 5, from(otherTeam, person));
	await commit(async (tx) => { (await needsIn(tx)).origins![damaged]!.card!.by = { person: "yes" } as never; });
	const untimed = await put("teamLead", "soon", from(otherTeam, person));
	// Another project's own card, at its top.
	const elsewhere = await put("teamLead", 1, { projectId: otherProject, team: otherProject, by: person }, otherProject);
	// More than 30 left out, older than every card shown.
	const early: string[] = [];
	for (let i = 0; i < 33; i++) {
		const origins = [from(otherTeam, agent(lead, web)), from(otherTeam, agent("forge", made.earlierSub)), undefined, from(team, agent(orchestratorAgent, made.topOwn))];
		early.push(await put(personOnlyKinds[i % personOnlyKinds.length]!, 1 + i / 100, origins[i % origins.length]));
	}
	const before = JSON.stringify(await read().snapshot(Needs, ctx));
	const stored = (JSON.parse(before) as NeedsDoc).registeredItems!;
	const olderThanShown = Object.values(stored).filter((card) => card.projectId === projectId && typeof card.createdAt === "number" && card.createdAt < 50);
	assert.ok(olderThanShown.length > 30, "more than 30 of the project's cards sort before the first one shown");
	assert.equal(Object.keys(stored).length, 50);

	const rows = (...given: [string, string][]) => given.map(([id, kind]) => ({ id, kind }));
	const forRoot = rows([byLead, "teamSettings"], [byPerson, "teamLead"]);
	const forWeb = rows([nestedSub, "teamRule"], [nested, "teamRemoval"], [other, "teamSettings"], [item, "teamPlanItem"]);
	const expected = [{ rows: forRoot, more: 0 }, { rows: forWeb, more: 0 }];
	assert.deepEqual(await commit((tx) => listsIn(tx)), expected);
	assert.deepEqual(await commit((tx) => listsIn(tx, [root, web], 30)), expected, "the first 30 are what is shown, however many were left out before");
	assert.deepEqual(await commit((tx) => listsIn(tx, [web], 2)), [{ rows: forWeb.slice(0, 2), more: 2 }], "more counts only what may be shown");
	assert.deepEqual(await commit((tx) => listsIn(tx, [web], 0)), [{ rows: [], more: 4 }]);
	for (const limit of [-1, 1.5, Number.NaN, 2 ** 53]) assert.deepEqual(await commit((tx) => listsIn(tx, [web], limit)), [none], `limit ${limit}`);
	for (const result of await commit((tx) => listsIn(tx))) {
		assert.deepEqual(Object.keys(result), ["rows", "more"]);
		for (const row of result.rows) assert.deepEqual(Object.keys(row), ["id", "kind"]);
	}
	assert.doesNotMatch(JSON.stringify(await commit((tx) => listsIn(tx))), /Card|label|data|createdAt|callId|origin|proposer|conversation/, "no payload, frame or origin");
	const hidden = [self, selfSub, earlierSub, missing, topSelf, atTop, selfItem, missingItem, damaged, untimed, elsewhere, ...early];
	const listed = JSON.stringify(await commit((tx) => listsIn(tx)));
	for (const id of hidden) assert.doesNotMatch(listed, new RegExp(`"${id}"`), id);
	step("the orchestrator and the lead above see others' cards for the team directly under them, oldest first, and only those are cut and counted");

	// Readers that see nothing: not the current lead or orchestrator, another project's, or a watcher.
	const sees = (conversations: readonly number[]) => commit((tx) => listsIn(tx, conversations));
	const nobody = [earlier, made.sub, made.earlierSub, made.nestedSub, made.topOwn, apiLead, otherTop, 99_999, 0, -1, 1.5];
	assert.deepEqual(await sees(nobody), nobody.map(() => none), "an earlier conversation, sub-chats, the own team's lead, another project and no conversation");
	for (const [one, gone] of [[team, web], [projectId, root]] as const) {
		watcher = one;
		assert.deepEqual(await sees([root, web]), [root, web].map((reader, i) => reader === gone ? none : expected[i]), `watcher ${one}`);
	}
	watcher = undefined;
	step("an earlier conversation, a sub-chat, a lead below, an unrelated project or a watcher sees nothing");

	// A change in the commit that reads, rolled back after: what it breaks leaves out those cards, and the rest is as it was.
	// The counts a team list may give come from the same filter: the orchestrator's all for the team under it, the lead's
	// all for the team under that.
	const countsFor = (lists: readonly { rows: readonly unknown[] }[]) => lists.map(({ rows }, i) => rows.length === 0 ? [] : [[[team, otherTeam][i], rows.length]]);
	const countsIn = async (tx: Tx) => [[...(await personOnlyCardCountsIn(tx, root))], [...(await personOnlyCardCountsIn(tx, web))]];
	assert.deepEqual(await commit(countsIn), countsFor(expected));
	const changed = async (name: string, change: (tx: Tx) => unknown, gone: readonly string[]) => {
		let found: unknown[] = [], counted: unknown[] = [];
		await assert.rejects(commit(async (tx) => {
			await change(tx);
			found = await listsIn(tx);
			counted = await countsIn(tx);
			throw new Error("rolled back");
		}), { message: "rolled back" });
		const left = expected.map(({ rows }) => ({ rows: rows.filter(({ id }) => !gone.includes(id)), more: 0 }));
		assert.deepEqual(found, left, name);
		assert.deepEqual(counted, countsFor(left), `${name}: counted as listed`);
	};
	const doc = (tx: Tx) => needsIn(tx);
	const copy = (value: unknown) => JSON.parse(JSON.stringify(value));
	const allShown = [...forRoot, ...forWeb].map(({ id }) => id);
	await changed("an alias kept beside a card shown, itself unresolved", async (tx) => {
		const cards = (await doc(tx)).registeredItems!;
		cards[`${nested}-alias`] = copy(cards[nested]);
	}, [nested]);
	await changed("a card left out that holds a shown card's id", async (tx) => { (await doc(tx)).registeredItems![self]!.id = other; }, [other]);
	await changed("a card of another project that holds a shown card's id", async (tx) => { (await doc(tx)).registeredItems![elsewhere]!.id = byLead; }, [byLead]);
	await changed("a built-in card that holds a shown card's id", async (tx) => {
		(await doc(tx)).items.n9999 = { kind: "question", id: nestedSub, projectId, conversationId: root, callId: null, createdAt: 1, question: "Q?" };
	}, [nestedSub]);
	await changed("a built-in card under a shown card's id", async (tx) => {
		(await doc(tx)).items[byPerson] = { kind: "question", id: byPerson, projectId, conversationId: root, callId: null, createdAt: 1, question: "Q?" };
	}, [byPerson]);
	await changed("a shown card kept under another key", async (tx) => {
		const cards = (await doc(tx)).registeredItems!;
		cards[`${item}-moved`] = copy(cards[item]);
		delete cards[item];
	}, [item]);
	await changed("a shown card's time not one", async (tx) => { (await doc(tx)).registeredItems![nested]!.createdAt = "60" as never; }, [nested]);
	await changed("a shown card's origin gone", async (tx) => { delete (await doc(tx)).origins![byLead]; }, [byLead]);
	await changed("a shown card of another project", async (tx) => { (await doc(tx)).registeredItems![byPerson]!.projectId = otherProject; }, [byPerson]);
	await changed("a shown card of another kind", async (tx) => { (await doc(tx)).registeredItems![other]!.kind = TEST_KIND as never; }, [other]);
	await changed("its proposal withdrawn", (tx) => withdrawNeed(tx, other), [other]);
	await changed("records that are not cards", async (tx) => {
		const cards = (await doc(tx)).registeredItems! as Record<string, unknown>;
		Object.assign(cards, { n88888: "garbage", n88889: null, n88890: [nested], junk: { id: 5 } });
	}, []);
	await changed("Needs unreadable", async (tx) => { (await doc(tx)).registeredItems = "damaged" as never; }, allShown);
	await changed("built-in cards unreadable", async (tx) => { (await doc(tx)).items = "damaged" as never; }, allShown);
	await changed("an unrelated project's tree damaged", async (tx) => { Object.assign((await tx.doc(Teams)).projects, { "p-damaged": "damaged" }); }, allShown);
	await changed("the team under removed", async (tx) => { (await tx.doc(Teams)).projects[projectId]!.teams[otherTeam]!.removedAt = 5; }, forWeb.map(({ id }) => id));
	await changed("the proposer's conversation deleted", async (tx) => { (await tx.doc(Library)).conversations[made.nestedSub]!.deleted = true; }, [nestedSub]);
	assert.deepEqual(await commit((tx) => listsIn(tx)), expected, "each change was rolled back");
	assert.deepEqual(await commit(countsIn), countsFor(expected), "and so were the counts");
	assert.equal(JSON.stringify(await read().snapshot(Needs, ctx)), before, "reading the lists stores nothing");
	step("a card two records answer to, or that is unresolved, malformed or damaged, is left out with no trace; the rest stand");
}));

// What a `team` list may count of 15.4's cards (#1383, part C3): for each team directly under the reader, the cards the
// list itself would show, from the same filter in one pass, by the target their proved facts give. No list reads it yet.
await test("person-only card counts, in SQLite: per team directly under the reader, as the list filters them", () => withWakeStore(async ({ commit, read, preview, restart }) => {
	const ctx = BACKGROUND_CONTEXT;
	const ids = await commit(projectIn);
	const { root, earlier, current: web, other: apiLead } = ids;
	const thirdTeam = "t-00000000-0000-0000-0000-000000000003";
	const made = await commit(async (tx) => {
		await putTeam(tx, teamFixture(ids));
		await putTeam(tx, { ...otherTeamFixture(ids), above: team });
		const { agents } = await tx.doc(Agents);
		agents.forge = { ...agents[lead]!, id: "forge", name: "Forge" };
		agents.anvil = { ...agents[lead]!, id: "anvil", name: "Anvil" };
		await putMember(tx, projectId, "forge", team);
		const chat = async (extra: Partial<Meta>) => {
			const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			(await tx.doc(Library)).conversations[id] = meta("Chat", { projectId, ...extra });
			return id;
		};
		const third = await chat({ agentId: "anvil" });
		await putTeam(tx, teamFixture(ids, { id: thirdTeam, above: team, lead: "anvil", conversation: third, earlier: [] }));
		return { third, sub: await chat({ agentId: "forge", parent: web }), earlierSub: await chat({ agentId: "forge", parent: earlier }) };
	});
	const readers = [root, web, apiLead, made.third, earlier, made.sub];
	const countsIn = async (tx: Tx) => {
		const found: [string, number][][] = [];
		for (const one of readers) {
			const counts = await personOnlyCardCountsIn(tx, one);
			assert.ok(counts instanceof Map);
			found.push([...counts].sort(([a], [b]) => a.localeCompare(b)));
		}
		return found;
	};
	const nothing = readers.map(() => []);
	assert.deepEqual(await commit(countsIn), nothing, "nothing with the preview off");
	await preview();
	assert.deepEqual(await commit(countsIn), nothing, "nothing stored, nothing counted");
	assert.equal(await read().snapshot(Needs, ctx), undefined, "a proved reader finds no Needs and leaves it absent");
	step("with no Needs stored, nothing is counted and Needs stays absent");

	for (const kind of personOnlyKinds) definePersonOnlyKind(kind);
	// Every frame names the lead under, and every payload a proposer and team of its own: neither is an origin.
	const payload = { label: "Card", proposer: { team: otherTeam, agentId: otherLead, conversationId: apiLead } };
	const putIn = async (tx: Tx, kind: string, createdAt: number, origin?: TeamCardOrigin) =>
		(await putTeamNeed(tx, { kind, projectId, conversationId: apiLead, callId: null, createdAt, data: payload } as never, origin)).id;
	const put = (kind: string, createdAt: number, origin?: TeamCardOrigin) => commit((tx) => putIn(tx, kind, createdAt, origin));
	const from = (target: string, by: CardOrigin["by"]): CardOrigin => ({ projectId, team: target, by });
	const agent = (agentId: string, conversationId: number) => ({ agentId, conversationId });
	const person = { person: true } as const;

	// A card put in the commit that reads, into a store with no Needs: counted there, and gone with the commit.
	let inCommit: unknown[] = [];
	await assert.rejects(commit(async (tx) => {
		const first = await countsIn(tx);
		assert.equal(await tx.hasDoc(Needs), false);
		const id = await putIn(tx, "teamLead", 5, from(thirdTeam, person));
		inCommit = [first, await countsIn(tx), await personOnlyCardsIn(tx, web), id];
		throw new Error("rolled back");
	}), { message: "rolled back" });
	assert.deepEqual(inCommit, [nothing, [[], [[thirdTeam, 1]], [], [], [], []], { rows: [{ id: "n1", kind: "teamLead" }], more: 0 }, "n1"]);
	assert.equal(await read().snapshot(Needs, ctx), undefined, "rolled back with its commit: Needs is still absent");
	step("a card put earlier in the same commit is counted there, though no Needs was stored");

	// Hidden by who proposed them, or by what they lack.
	const hidden = [
		await put("teamSettings", 10, from(otherTeam, agent(lead, web))),
		await put("teamLead", 10, from(otherTeam, agent("forge", made.sub))),
		await put("teamRule", 10, from(thirdTeam, agent("forge", made.earlierSub))),
		await put("teamSettings", 10, from(thirdTeam, agent(lead, earlier))),
		await put("teamLead", 10, from(team, agent(orchestratorAgent, root))),
		await put("teamLead", 10),
	];
	hidden.push(await put("teamPlanItem", 10, { proposal: hidden[0]! }));
	// Counted: two for each team under the lead, and two for the team under the top.
	const otherByPerson = await put("teamRemoval", 20, from(otherTeam, person));
	const otherByLead = await put("teamSettings", 20, from(otherTeam, agent(otherLead, apiLead)));
	// Its frame and payload name the other lead and its team; its origin, the third.
	const thirdByPerson = await put("teamLead", 30, from(thirdTeam, person));
	const thirdByLead = await put("teamRule", 30, from(thirdTeam, agent("anvil", made.third)));
	const topByPerson = await put("lookOver", 40, from(team, person));
	const topByLead = await put("teamSettings", 40, from(team, agent(lead, web)));
	const expected = [[[team, 2]], [[otherTeam, 2], [thirdTeam, 2]], [], [], [], []];
	assert.deepEqual(await commit(countsIn), expected);
	const lists = await commit(async (tx) => [await personOnlyCardsIn(tx, root), await personOnlyCardsIn(tx, web)]);
	assert.deepEqual(lists.map(({ rows }) => rows.map(({ id }) => id).sort()), [[topByPerson, topByLead].sort(), [otherByPerson, otherByLead, thirdByPerson, thirdByLead].sort()],
		"what is counted is what the list shows");
	for (const id of hidden) assert.doesNotMatch(JSON.stringify(lists), new RegExp(`"${id}"`), id);
	assert.doesNotMatch(JSON.stringify([...(await commit((tx) => personOnlyCardCountsIn(tx, web))).entries()]), /n[0-9]|Card|label|createdAt|origin|proposer|conversation|total/,
		"team ids and counts alone: no card, time, origin, frame or total");
	step("each team directly under the reader gets the cards its own proved origin targets, never its frame's, its proposers' hidden");

	// Changes in the commit that reads, rolled back after.
	const changed = async (name: string, change: (tx: Tx) => unknown, want: unknown[]) => {
		let found: unknown[] = [];
		await assert.rejects(commit(async (tx) => {
			await change(tx);
			found = await countsIn(tx);
			throw new Error("rolled back");
		}), { message: "rolled back" });
		assert.deepEqual(found, want, name);
	};
	const copy = (value: unknown) => JSON.parse(JSON.stringify(value));
	const webCounts = (counts: [string, number][]) => [expected[0], counts, [], [], [], []];
	await changed("an alias of each card for the third team: that team is not counted at all", async (tx) => {
		const cards = (await needsIn(tx)).registeredItems!;
		for (const id of [thirdByPerson, thirdByLead]) cards[`${id}-alias`] = copy(cards[id]);
	}, webCounts([[otherTeam, 2]]));
	await changed("a card's frame and payload moved to another team: counted where its origin is", async (tx) => {
		const card = (await needsIn(tx)).registeredItems![thirdByPerson] as unknown as Record<string, unknown>;
		Object.assign(card, { conversationId: made.third, data: { label: "Card", proposer: { team: thirdTeam, agentId: "anvil", conversationId: made.third } } });
		const other = (await needsIn(tx)).registeredItems![otherByPerson] as unknown as Record<string, unknown>;
		Object.assign(other, { conversationId: made.third, data: { team: thirdTeam } });
	}, expected);
	await changed("its private origin moved: counted under the team that origin targets", async (tx) => {
		(await needsIn(tx)).origins![thirdByPerson]!.card!.team = otherTeam;
	}, webCounts([[otherTeam, 3], [thirdTeam, 1]]));
	await changed("a target team removed", async (tx) => { (await tx.doc(Teams)).projects[projectId]!.teams[thirdTeam]!.removedAt = 5; }, webCounts([[otherTeam, 2]]));
	await changed("a card's time not one", async (tx) => { (await needsIn(tx)).registeredItems![otherByLead]!.createdAt = "20" as never; }, webCounts([[otherTeam, 1], [thirdTeam, 2]]));
	await changed("Needs unreadable", async (tx) => { (await needsIn(tx)).registeredItems = "damaged" as never; }, nothing);
	// Team ids the records hold that name an object's own fields: counted as any other, each as itself.
	const names = ["constructor", "__proto__", "toString"];
	const withNames: [string, number][] = [[otherTeam, 2], [thirdTeam, 2], ...names.map((name): [string, number] => [name, 1])];
	await changed("team ids that are an object's field names", async (tx) => {
		const { teams: kept } = (await tx.doc(Teams)).projects[projectId]!;
		const cards = (await needsIn(tx)).registeredItems!, origins = (await needsIn(tx)).origins!;
		for (const [i, name] of names.entries()) {
			kept[name] = { ...copy(kept[thirdTeam]), id: name, lead: `lead-${i}`, conversation: null };
			const id = `n${900 + i}`;
			cards[id] = { ...copy(cards[thirdByPerson]), id };
			origins[id] = { card: from(name, person) };
		}
	}, webCounts(withNames.sort(([a], [b]) => a.localeCompare(b))));
	step("an alias, a removed target or a damaged card leaves its count out, a team at none is not named, and a frame moves nothing");

	for (const [one, gone] of [[team, 1], [projectId, 0]] as const) {
		watcher = one;
		assert.deepEqual(await commit(countsIn), expected.map((counts, i) => i === gone ? [] : counts), `watcher ${one}`);
	}
	watcher = undefined;
	step("a watcher's conversation counts nothing");

	const before = JSON.stringify(await read().snapshot(Needs, ctx));
	await restart();
	assert.deepEqual(await commit(countsIn), expected, "the same after a restart");
	assert.equal(JSON.stringify(await read().snapshot(Needs, ctx)), before, "counting stores nothing");
	step("after a restart, the same counts from what is stored, and counting stores nothing");
}));

// C6: the state builder will need the exact recipient's eligible cards, whole, to order them with ordinary needs.
await test("private state card ordering in SQLite: a proved lead below the top, uncut and without a frame", (t) => withWakeStore(async ({ commit, read, preview, restart }) => {
	const ctx = BACKGROUND_CONTEXT;
	const state = (conversationId: number) => commit((tx) => personOnlyStateCardsIn(tx, conversationId));
	assert.equal(await state(1), undefined, "missing reader on a fresh store");
	await commit(async (tx) => {
		assert.equal(await tx.hasDoc(Library), false);
		assert.equal(await tx.hasDoc(Projects), false);
		assert.equal(await tx.hasDoc(Agents), false);
		assert.equal(await tx.hasDoc(Teams), false);
		assert.equal(await tx.hasDoc(Needs), false);
	});

	const ids = await commit(projectIn);
	const { root, earlier, current: web, other: api } = ids;
	const [sub, earlierSub] = await commit(async (tx) => {
		await putTeam(tx, teamFixture(ids));
		await putTeam(tx, { ...otherTeamFixture(ids), above: team });
		const { conversations } = await tx.doc(Library);
		const worker = async (parent: number) => {
			const id = Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
			conversations[id] = meta("Worker", { projectId, agentId: otherLead, parent });
			return id;
		};
		return [await worker(web), await worker(earlier)];
	});
	assert.equal(await state(web), undefined, "preview off");
	await preview();
	assert.deepEqual(await state(web), [], "proved reader, but no Needs");
	assert.equal(await read().snapshot(Needs, ctx), undefined, "Needs stays absent");

	// The frame names the top and the payload names a proposer of its own. Neither is read as evidence.
	const data = { label: "Card", proposer: { team, agentId: lead, conversationId: web } };
	const from = (target: string, by: CardOrigin["by"] = { person: true }): CardOrigin => ({ projectId, team: target, by });
	const putIn = async (tx: Tx, kind: string, createdAt: number | string, origin?: TeamCardOrigin) => {
		const { id } = await putTeamNeed(tx, { kind, projectId, conversationId: root, callId: null, createdAt, data } as never, origin);
		return { id, kind, createdAt };
	};
	const put = (kind: string, createdAt: number | string, origin?: TeamCardOrigin) => commit((tx) => putIn(tx, kind, createdAt, origin));
	await assert.rejects(commit(async (tx) => {
		const row = await putIn(tx, "teamLead", 42, from(otherTeam));
		assert.deepEqual(await personOnlyStateCardsIn(tx, web), [row]);
		throw new Error("rolled back");
	}), { message: "rolled back" });
	assert.equal(await read().snapshot(Needs, ctx), undefined, "a first put rolled back, including the store itself");
	assert.deepEqual(await state(web), []);

	const self = await put("teamLead", 1, from(otherTeam, { agentId: lead, conversationId: web }));
	await put("teamRule", 2, from(otherTeam, { agentId: otherLead, conversationId: sub }));
	await put("teamRule", 3, from(otherTeam, { agentId: otherLead, conversationId: earlierSub }));
	await put("teamSettings", 4);
	await put("teamPlanItem", 5, { proposal: self.id });
	const rootOnly = await put("teamLead", 6, from(team));
	await put("teamRemoval", "soon", from(otherTeam));
	await commit((tx) => putNeed(tx, { projectId, conversationId: web, callId: null, kind: "question", question: "Private words", createdAt: 8 }));
	const tie9 = await put("teamRemoval", 100, from(otherTeam));
	const tie10 = await put("teamSettings", 100, from(otherTeam, { agentId: otherLead, conversationId: api }));
	assert.deepEqual([tie9.id, tie10.id], ["n9", "n10"]);
	const later = await commit(async (tx) => {
		const rows = [];
		for (let i = 0; i < 31; i++) rows.push(await putIn(tx, i % 2 === 0 ? "teamRule" : "teamLead", 200 + i, from(otherTeam)));
		return rows;
	});
	const first = await put("lookOver", 90, from(otherTeam));
	await commit(async (tx) => {
		const doc = await needsIn(tx);
		const cards: NonNullable<NeedsDoc["registeredItems"]> = JSON.parse(JSON.stringify(doc.registeredItems));
		// Invert the tied ids in storage so a stable time-only sort cannot pass by insertion order.
		const { [tie9.id]: ninth, ...rest } = cards;
		doc.registeredItems = { ...rest, [tie9.id]: ninth! };
		assert.deepEqual(Object.keys(doc.registeredItems).filter((id) => id === tie9.id || id === tie10.id), [tie10.id, tie9.id]);
		assert.deepEqual((await personOnlyStateCardsIn(tx, web))?.slice(0, 3), [first, tie9, tie10]);
	});
	const want = [first, tie9, tie10, ...later];
	assert.equal(want.length, 34);
	assert.deepEqual(await state(web), want, "exact id, kind and stored time, with no frame, target, text or pre-cut");
	assert.deepEqual(await state(api), [], "a proved lead with stored Needs but no eligible cards");
	for (const one of [root, earlier, sub, earlierSub, 99_999]) assert.equal(await state(one), undefined, `not a recipient: ${one}`);
	try {
		watcher = team;
		assert.equal(await state(web), undefined, "watcher is not a recipient");
	} finally {
		watcher = undefined;
	}
	const plain = want.map(({ id, kind }) => ({ id, kind }));
	const publicReads = async () => {
		assert.deepEqual(await commit((tx) => personOnlyCardsIn(tx, web, 30)), { rows: plain.slice(0, 30), more: 4 });
		assert.deepEqual(await commit((tx) => personOnlyCardsIn(tx, root)), { rows: [{ id: rootOnly.id, kind: rootOnly.kind }], more: 0 },
			"the old list still serves the top and shows no timestamp");
		assert.deepEqual(await commit((tx) => personOnlyCardCountsIn(tx, web)), new Map([[otherTeam, 34]]));
	};
	await publicReads();

	for (const [name, id] of [["top", root], ["below the top", web]] as const) {
		await t.test(`no private reads for a current conversation also kept as earlier (${name})`, async () => {
			let found;
			await assert.rejects(commit(async (tx) => {
				const holder = id === root ? (await tx.doc(Projects)).projects[projectId]! : (await tx.doc(Teams)).projects[projectId]!.teams[team]!;
				holder.earlier.push(id);
				found = {
					reader: (await personOnlyReaderIn(tx, id)) !== undefined,
					list: await personOnlyCardsIn(tx, id, 1),
					counts: [...(await personOnlyCardCountsIn(tx, id))],
					state: await personOnlyStateCardsIn(tx, id),
					empty: await personOnlyStateCardsIn(tx, api),
				};
				throw new Error("rolled back");
			}), { message: "rolled back" });
			assert.deepEqual(found, { reader: false, list: { rows: [], more: 0 }, counts: [], state: undefined, empty: [] },
				"contradictory lineage is unproved, not known empty");
		});
	}

	const before = await read().snapshot(Needs, ctx);
	await assert.rejects(commit(async (tx) => {
		await withdrawNeed(tx, first.id);
		assert.deepEqual(await personOnlyStateCardsIn(tx, web), want.slice(1), "withdrawal visible inside its own transaction");
		(await needsIn(tx)).registeredItems = "damaged" as never;
		assert.equal(await personOnlyStateCardsIn(tx, web), undefined, "unreadable Needs is not known empty");
		throw new Error("rolled back");
	}), { message: "rolled back" });
	await assert.rejects(commit(async (tx) => {
		(await tx.doc(Teams)).projects[projectId]!.teams[team]!.earlier = "damaged" as never;
		assert.equal(await personOnlyStateCardsIn(tx, web), undefined, "failed reader proof is not known empty");
		throw new Error("rolled back");
	}), { message: "rolled back" });
	assert.deepEqual(await state(web), want);
	await restart();
	assert.deepEqual(await state(web), want, "only the committed evidence survives restart");
	await publicReads();
	assert.deepEqual(await read().snapshot(Needs, ctx), before, "reads and rolled-back changes left Needs as it was");
}));
