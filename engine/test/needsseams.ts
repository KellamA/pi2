// Needs you (#462, docs/projects.md 3.9), without an engine: `claim`, `putNeed`, `withdrawNeed`, `onAnswer` and the list
// as sent, against a stand-in engine and host with a real Inbox and a stand-in harness whose commits run one at a time,
// as pi durable's do, and change nothing when they throw. needs.ts (the test) drives the same through a real engine.
//
// What an answer to a reach request, a proposed rule or a limit card does is registered with `onAnswer` by changes.ts
// and projectlimitstarts.ts, which this test leaves out: until a kind has its handler, an answer to it is refused and
// the item stays waiting.

import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import type { Host } from "../src/extensions.ts";
import { type Engine, FEATURES } from "../src/features.ts";
import { answerText, checkAnswer, claim, defineNeedKind, GONE, type NeedItem, type NeedKindDefinition, needItems, needs, needsIn, onAnswer, putNeed, registeredNeedItems, type StoredNeed, storedNeeds, withdrawNeed } from "../src/needs.ts";
import { defaultProjectSettings, type Project, projects, type Start } from "../src/projects.ts";
import { Inbox, type InboxItem, type Meta } from "../src/state.ts";
import { teams } from "../src/teams.ts";
import { until } from "./patience.ts";

function step(name: string): void {
	console.log(`ok  ${name}`);
}

// Its place in FEATURES: after projects, so its greeting comes after the projects' (4.4).
assert.ok(FEATURES.indexOf(projects) < FEATURES.indexOf(needs));
step("the needs feature comes after projects in FEATURES");

// ---- A stand-in harness: documents by kind; one commit at a time; a commit that throws changes nothing

const docs = new Map<string, any>();
const observers: { advance: (observation: any) => void }[] = [];
let commits = 0;
let chain: Promise<unknown> = Promise.resolve();
const harness = {
	snapshot: async (token: any) => (docs.has(token.definition.kind) ? structuredClone(docs.get(token.definition.kind)) : undefined),
	commit: <T>(edit: (tx: Tx) => Promise<T>): Promise<T> => {
		const run = chain.then(async () => {
			const working = new Map<string, any>();
			const tx = {
				doc: async (token: any) => {
					const kind = token.definition.kind as string;
					if (!working.has(kind)) working.set(kind, structuredClone(docs.get(kind) ?? token.definition.initial()));
					return working.get(kind);
				},
			} as unknown as Tx;
			const value = await edit(tx);
			for (const [kind, doc] of working) docs.set(kind, doc);
			commits += 1;
			for (const observer of observers) observer.advance({ changes: [...working.keys()].map((kind) => ({ type: "document", record: { kind } })) });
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
const engine = {
	harness: () => harness,
	context: () => BACKGROUND_CONTEXT,
	setting: (key: string) => saved[key],
	saveSetting: (key: string, value: unknown) => void (saved[key] = value),
	broadcast: (message: unknown) => void broadcasts.push(message),
	log: () => {},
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
// Two answers at once, by two routes: the first is taken, the second finds it gone and changes nothing.
const both = await Promise.allSettled([claim("11", { kind: "approval", decision: "deny" }), claim("11", { kind: "approval", decision: "once" })]);
assert.equal(both[0].status, "fulfilled");
assert.equal(both[1].status, "rejected");
assert.equal((both[1] as PromiseRejectedResult).reason.message, GONE);
assert.equal(await approval, "deny");
await claim("10", { kind: "question", text: "main" });
assert.equal(await question, "main");
await assert.rejects(claim("10", { kind: "question", text: "again" }), { message: GONE });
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

// ---- needs.list: of one project, and an unknown one refused

await put({ kind: "question", projectId: "p1", conversationId: 1, callId: null, question: "Kept?" });
assert.equal(((await handlers["needs.list"]!({ projectId: "p1" })) as { items: NeedItem[] }).items.length, 1);
await assert.rejects(handlers["needs.list"]!({ projectId: "p9" }), { message: "Unknown project: p9" });
step("needs.list of one project; an unknown project refused");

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
