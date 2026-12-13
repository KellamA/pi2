import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type JsonObject, LiveDoc, type SessionDocToken, type Tx } from "@earendil-works/pi-durable";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { claim, defineNeedKind, deviceSeesNeedIn, leadAnswerSiteIn, leadNeedIn, type NeedDeviceProof, type NeedItem, needItems, needs, needsIn, onAnswer, putTeamNeed, teamsNeedItems, teamsNeedsYouTool } from "../src/needs.ts";
import { defaultProjectSettings, type News, type Project, projects, SWITCH_NAMES } from "../src/projects.ts";
import { Inbox, type InboxItem, type Meta } from "../src/state.ts";
import { deviceSeesNeedItem, teams, Teams, type Team, teamsFieldsForDevice, wireWatcher } from "../src/teams.ts";
import { askedInOf, leadNeedRefusal, needStatus, PERSON_ONLY_KINDS, personOnlyCardFor, personOnlyCardsFor, type LeadNeed, type NeedAnswerSite, type NeedAsker, type PersonOnlyCardFacts, type PersonOnlyCardReader } from "../src/needstree.ts";

declare module "../src/needs.ts" {
	interface NeedKindTypes {
		lookOver: { data: { proposal: string }; answer: { accept: boolean }; item: { proposal: string } };
	}
}

const id = "n12";
const projectId = "p";
const web = { id: "t-web", confirmedName: "Web" };
const api = { id: "t-api", confirmedName: "API" };
const db = { id: "t-db", confirmedName: "Data" };
const feedback = { id: "t-feedback", confirmedName: "Feedback" };
const site = (team: NeedAnswerSite["team"], answerQuestions = true): NeedAnswerSite => ({ projectId, team, current: true, answerQuestions });
const top = site(null);
const webLead = site(web);
const worker = (path: NeedAsker["path"], ownerTeamId = path.at(-1)?.id ?? projectId, runGoing = true): NeedAsker => ({
	projectId, path, watcher: false, agentName: "Forge", source: { kind: "subchat", id: 14, ownerTeamId, runGoing },
});
const lead = (path: NeedAsker["path"], current = true, watcher = false): NeedAsker => ({
	projectId, path, watcher, agentName: "Not the confirmed name", source: { kind: "lead", current },
});
const question = (asker: NeedAsker, changes: Partial<LeadNeed> = {}): LeadNeed => ({
	projectId, kind: "question", named: "a question", blocking: false, asked: "needs_you", asker, ...changes,
});
const webQuestion = question(worker([web]));
const notYours = `${id} was not asked in your team: only the person answers it.`;
const gone = "This is no longer waiting: it was answered or withdrawn.";
const noProvenance = `${id} was not put with needs_you: only the person answers it.`;
const off = (name: string) => `Answering for the person is off for ${name}: ${id} waits for the person.`;

// These callers apply the same predicate. Fresh facts at claim time, not a listing result, grant permission.
const listed = (by: NeedAnswerSite | undefined, need: LeadNeed | undefined) => leadNeedRefusal(id, by, need) === undefined;
const claimRefusal = (by: NeedAnswerSite | undefined, need: LeadNeed | undefined) => leadNeedRefusal(id, by, need);

test("only a current, proven answering site may list or claim", () => {
	assert.equal(leadNeedRefusal(undefined, undefined, undefined), "Name the item to answer: need, as n12.");
	assert.equal(leadNeedRefusal("   ", webLead, webQuestion), "Name the item to answer: need, as n12.");
	assert.equal(claimRefusal(site(web, false), undefined), gone);
	assert.equal(claimRefusal(undefined, undefined), notYours);
	assert.equal(claimRefusal(undefined, webQuestion), notYours);
	assert.equal(claimRefusal({ ...webLead, current: false }, webQuestion), notYours);
	const forbidden = { ...webQuestion, kind: "approval", named: "an approval" };
	assert.equal(claimRefusal(site(web, false), forbidden), off("Web"));
	assert.equal(claimRefusal(site(null, false), question(worker([]))), off("Orchestrator"));
	assert.equal(claimRefusal(site({ id: "t-web" }, false), webQuestion), off("t-web"));
});

test("the top's switch is separate; a deeper lead loses eligibility when its effective switch goes off", () => {
	const topOff = site(null, false);
	const own = question(worker([]));
	assert.ok(listed(top, own));
	assert.equal(claimRefusal(top, own), undefined);
	assert.ok(!listed(topOff, own));
	assert.equal(claimRefusal(topOff, own), off("Orchestrator"));
	assert.ok(listed(webLead, webQuestion));
	assert.equal(claimRefusal(webLead, webQuestion), undefined);
	const deeper = question(worker([web, api, db]));
	// The resolver supplies the effective switch; an intermediate switch turning off changes that fact at claim.
	assert.ok(listed(site(db), deeper));
	assert.equal(claimRefusal(site(db), deeper), undefined);
	assert.ok(!listed(site(db, false), deeper));
	assert.equal(claimRefusal(site(db, false), deeper), off("Data"));
});

test("only its own active sub-chat or the current lead directly under it may ask a lead", () => {
	const direct = question(lead([web, api]), { kind: "decision", named: "a decision" });
	assert.ok(listed(webLead, direct));
	assert.equal(claimRefusal(webLead, direct), undefined);
	assert.equal(claimRefusal(top, question(lead([web]), { asked: undefined })), `${id} was asked by a lead under you: only the person answers it.`);
	assert.equal(claimRefusal(webLead, question(lead([web, api], false))), notYours);
	assert.equal(claimRefusal(webLead, question(lead([web]))), notYours);
	const underApi = `${id} was asked under API: API answers it, if the person allowed it, or the person.`;
	assert.equal(claimRefusal(webLead, question(lead([web, api, db]))), underApi);
	assert.equal(claimRefusal(webLead, question(worker([web, api]))), underApi);
	assert.equal(claimRefusal(webLead, question(worker([web, { id: api.id }]))), `${id} was asked under t-api: t-api answers it, if the person allowed it, or the person.`);
	assert.equal(claimRefusal(webLead, question(worker([api]))), gone);
	assert.equal(claimRefusal(webLead, question(worker([web], api.id))), notYours);
	assert.equal(claimRefusal(webLead, question(worker([api], web.id))), gone);
	assert.equal(claimRefusal(webLead, question({ ...worker([web]), projectId: "other" })), gone);
	assert.equal(claimRefusal(webLead, { ...webQuestion, projectId: "other" }), gone);
	assert.equal(claimRefusal(webLead, { ...webQuestion, asker: undefined }), gone);
	assert.equal(claimRefusal(webLead, question({ ...worker([web]), source: { kind: "agent" } })), notYours);
	assert.ok(!listed(top, direct));
	assert.ok(!listed(webLead, question(worker([web, api, db]))));
});

test("a deeper team is named only when the source is one its lead could answer", () => {
	assert.equal(claimRefusal(webLead, question({ ...worker([web, api]), source: { kind: "agent" } })), notYours);
	assert.equal(claimRefusal(webLead, question(worker([web, api], web.id))), notYours);
	assert.equal(claimRefusal(webLead, question(worker([web, api], api.id, false))), notYours);
	assert.equal(claimRefusal(webLead, question(lead([web, api, db], false))), notYours);
});

const nonQuestions = [
	["approval", "an approval", "n12 is an approval: only the person answers it."],
	["reach", "a request for more reach", "n12 is a request for more reach: only the person answers it."],
	["rule", "a proposed rule", "n12 is a proposed rule: only the person answers it."],
	["limit", "a start refused for a limit", "n12 is a start refused for a limit: only the person answers it."],
	["teamLead", "a proposed lead", "n12 is a proposed lead: only the person answers it."],
	["teamSettings", "a proposed change to a team", "n12 is a proposed change to a team: only the person answers it."],
	["teamPlanItem", "an item in a plan", "n12 is an item in a plan: only the person answers it."],
	["commandCheck", "a command check", "n12 is a command check: only the person answers it."],
	["toolCheck", "a tool check", "n12 is a tool check: only the person answers it."],
	["workWake", "a work-list wake-up", "n12 is a work-list wake-up: only the person answers it."],
	["lookOver", "a proposal", "n12 is a proposal: only the person answers it."],
	["teamRemoval", "a team's removal", "n12 is a team's removal: only the person answers it."],
	["teamRule", "a proposed team rule", "n12 is a proposed team rule: only the person answers it."],
	["unknownKind", "an unknown kind of card", "n12 is an unknown kind of card: only the person answers it."],
] as const;
for (const [kind, named, refusal] of nonQuestions) {
	test(`the ${kind} kind can never be answered by a lead, even with an ask mark`, () => {
		const need = { ...webQuestion, kind, named, blocking: kind === "approval" };
		assert.ok(!listed(webLead, need));
		assert.equal(claimRefusal(webLead, need), refusal);
	});
}

test("blocking ask_user and present, stored present and older needs never qualify", () => {
	assert.equal(claimRefusal(webLead, { ...webQuestion, blocking: true }), `${id} is a question its agent waits on: only the person answers it.`);
	assert.equal(claimRefusal(webLead, { ...webQuestion, blocking: true, kind: "decision" }), noProvenance);
	for (const kind of ["question", "decision"]) {
		const need = { ...webQuestion, kind, asked: undefined };
		assert.ok(!listed(webLead, need));
		assert.equal(claimRefusal(webLead, need), noProvenance);
	}
});

test("watcher, for-person and ended-run refusals stay in order", () => {
	const watch = question(lead([web, feedback], true, true), { forPerson: true });
	assert.ok(!listed(webLead, watch));
	assert.equal(claimRefusal(webLead, watch), `${id} was asked by Feedback, which reads outside text: only the person answers it.`);
	const ended = question(worker([web], web.id, false));
	assert.ok(!listed(webLead, ended));
	assert.equal(claimRefusal(webLead, { ...ended, forPerson: true }), `${id} is for the person alone, as its asker said.`);
	assert.equal(claimRefusal(webLead, ended), `Sub-chat 14's run has ended, so your answer would come back to you: continue the sub-chat with delegate, or leave ${id} for the person.`);
});

test("a watcher's otherwise eligible sub-chat waits for the person", () => {
	const need = question({ ...worker([web, feedback]), watcher: true });
	assert.ok(!listed(site(feedback), need));
	assert.equal(claimRefusal(site(feedback), need), "n12 was asked by Feedback, which reads outside text: only the person answers it.");
});

test("the orchestrator may not answer a lower team's sub-chat", () => {
	assert.ok(!listed(top, webQuestion));
	assert.equal(claimRefusal(top, webQuestion), "n12 was asked under Web: Web answers it, if the person allowed it, or the person.");
});

test("paired failures report the first refusal", () => {
	assert.equal(claimRefusal(site(null, false), question(lead([web]))), "Answering for the person is off for Orchestrator: n12 waits for the person.");
	const sibling = question(worker([api]));
	const reach = { ...sibling, kind: "reach", named: "a request for more reach" };
	assert.equal(claimRefusal(site(web, false), reach), gone);
	assert.equal(claimRefusal(webLead, { ...sibling, asked: undefined }), gone);
	assert.equal(claimRefusal(webLead, question(lead([feedback], true, true))), gone);
	assert.equal(claimRefusal(top, { ...reach, asker: undefined }), "n12 is a request for more reach: only the person answers it.");
	assert.equal(claimRefusal(top, { ...reach, projectId: "other" }), gone);
});

test("askedIn only frames teams under the top, using confirmed names or ids and the attributed worker name", () => {
	assert.equal(askedInOf(worker([])), undefined);
	assert.equal(askedInOf(lead([])), undefined);
	assert.deepEqual(askedInOf(worker([web, { id: api.id }])), { team: api.id, line: "Web › t-api › Forge", watcher: false });
	assert.deepEqual(askedInOf({ ...worker([web]), agentName: "Forge\nWorker" }), { team: web.id, line: "Web › Forge Worker", watcher: false });
	assert.deepEqual(askedInOf(lead([web])), { team: web.id, line: "Web", watcher: false });
	assert.deepEqual(askedInOf(lead([web, feedback], true, true)), { team: feedback.id, line: "Web › Feedback", watcher: true });
});

test("news uses fixed status words rather than the card's text", () => {
	const asker = worker([web]);
	const lines = {
		approval: "asked the person for approval.", reach: "asked the person for more reach.", rule: "proposed a rule to the person.",
		limit: "is held by the project's limit.", question: "asked the person a question only the person answers.",
		decision: "asked the person a question only the person answers.",
	};
	for (const [kind, line] of Object.entries(lines)) assert.equal(needStatus(asker, kind), `Forge's sub-chat 14 ${line}`);
	assert.equal(needStatus({ ...asker, source: { kind: "agent" } }, "approval"), "An agent asked the person for approval.");
	assert.equal(needStatus(asker, "lookOver"), undefined);
	assert.equal(Reflect.apply(needStatus, undefined, [asker, "decision", true]), "Forge's sub-chat 14 asked the person a question only the person answers.");
	assert.equal(needStatus(lead([web]), "question"), "Web asked the person a question only the person answers.");
	assert.equal(needStatus(lead([]), "question"), "Orchestrator asked the person a question only the person answers.");
	assert.equal(needStatus(lead([web, feedback], true, true), "approval"), "Feedback asked the person a question.");
});

// #1383 B: a person-only card in a model's read. The facts are what part C reads in one transaction; here they are given.
// The tree: the top p (orchestrator p, conversation 1, earlier 100), t-web under it (lead web, 2, earlier 200), t-api under
// t-web (lead api, 3, earlier 300), t-db under t-api (lead db, 5), and the watcher t-feedback under t-web (lead feedback, 4).
const NINE = ["teamLead", "teamSettings", "teamPlanItem", "commandCheck", "toolCheck", "workWake", "lookOver", "teamRemoval", "teamRule"];
const reading = {};
const byApi = { agentId: "api", conversationId: 3 };
const card = (more: Record<string, unknown> = {}): PersonOnlyCardFacts => ({
	read: reading, id: "n12", kind: "teamSettings", projectId, pending: true, origin: { projectId, team: "t-api", by: byApi },
	target: { projectId, path: ["t-web", "t-api"] }, proposer: { projectId, agentId: "api", chain: [3] }, ...more,
} as PersonOnlyCardFacts);
const byPerson = (team = "t-api", path = ["t-web", "t-api"]) => card({ origin: { projectId, team, by: { person: true } }, target: { projectId, path }, proposer: undefined });
const byAgent = (agentId: string, chain: number[], more: Record<string, unknown> = {}) =>
	card({ origin: { projectId, team: "t-api", by: { agentId, conversationId: chain[0] } }, proposer: { projectId, agentId, chain }, ...more });
const reader = (more: Record<string, unknown> = {}): PersonOnlyCardReader => ({
	read: reading, projectId, on: true, team: "t-web", current: true, watcher: false, agentId: "web", conversationId: 2, chain: [2], earlier: [200], ...more,
} as PersonOnlyCardReader);
const topReader = reader({ team: null, agentId: "p", conversationId: 1, chain: [1], earlier: [100] });
const apiReader = reader({ team: "t-api", agentId: "api", conversationId: 3, chain: [3], earlier: [300] });
const webCard = (by: unknown = { agentId: "web", conversationId: 2 }, chain: number[] | null = [2], agentId = "web") =>
	card({ origin: { projectId, team: "t-web", by }, target: { projectId, path: ["t-web"] }, proposer: chain === null ? undefined : { projectId, agentId, chain } });

test("the nine person-only kinds are exactly the set the needs tools and origins use", () => {
	assert.deepEqual([...PERSON_ONLY_KINDS], NINE);
});

const shown: [string, PersonOnlyCardFacts, PersonOnlyCardReader][] = [
	...NINE.map((kind): [string, PersonOnlyCardFacts, PersonOnlyCardReader] => [`a waiting ${kind} for t-api, to t-web's current lead`, card({ kind }), reader()]),
	["the person's origin, distinct from none", byPerson(), reader()],
	["a plan's item with the origin it inherited from its proposal", card({ kind: "teamPlanItem", id: "n40" }), reader()],
	["t-api's lead proposed in its conversation before Start fresh", byAgent("api", [300]), reader()],
	["a sub-chat of t-api's lead proposed", byAgent("forge", [14, 3]), reader()],
	["a sub-chat of t-api's earlier lead conversation proposed", byAgent("forge", [15, 300]), reader()],
	["a card for t-web, to the orchestrator above it", webCard(), topReader],
	["the person's card for t-web, to the orchestrator", webCard({ person: true }, null), topReader],
	["a card for t-db, to t-api's lead", card({ origin: { projectId, team: "t-db", by: { agentId: "db", conversationId: 5 } }, target: { projectId, path: ["t-web", "t-api", "t-db"] }, proposer: { projectId, agentId: "db", chain: [5] } }), apiReader],
	["a long opaque proposer id", byAgent(`forge-${"x".repeat(220)}`, [14, 3]), reader()],
];
for (const [name, facts, by] of shown) {
	test(`shown as id and kind only: ${name}`, () => {
		const row = personOnlyCardFor(facts, by);
		assert.deepEqual(row, { id: facts.id, kind: facts.kind });
		assert.deepEqual(Object.keys(row!), ["id", "kind"]);
	});
}

const damaged = (value: unknown) => value as never;
const hidden: [string, PersonOnlyCardFacts, PersonOnlyCardReader][] = [
	// The card and its kind.
	["no longer waiting", card({ pending: false }), reader()],
	["waiting as a damaged flag", card({ pending: "true" }), reader()],
	["an unknown kind", card({ kind: "teamThing" }), reader()],
	["a kind that is not text", card({ kind: damaged(["teamLead"]) }), reader()],
	...["question", "decision", "approval", "reach", "rule", "limit"].map((kind): [string, PersonOnlyCardFacts, PersonOnlyCardReader] => [`the built-in ${kind}, which keeps its own reads`, card({ kind }), reader()]),
	...["", "12", "n0", "n012", "n12 ", "__proto__"].map((id): [string, PersonOnlyCardFacts, PersonOnlyCardReader] => [`a damaged id ${JSON.stringify(id)}`, card({ id }), reader()]),
	["an id that is not text", card({ id: damaged(12) }), reader()],
	["of another project", card({ projectId: "other" }), reader()],
	["read in another transaction", card({ read: {} }), reader()],
	["with no reading named", card({ read: damaged(null) }), reader({ read: damaged(null) })],
	// Its provenance.
	["no origin: unresolved", card({ origin: undefined }), reader()],
	["an origin of another project", card({ origin: { projectId: "other", team: "t-api", by: byApi } }), reader()],
	["an origin with a field more", card({ origin: { projectId, team: "t-api", by: byApi, frame: 1 } }), reader()],
	["an origin with no team", card({ origin: { projectId, team: "", by: byApi } }), reader()],
	["an origin by the person, not true", card({ origin: { projectId, team: "t-api", by: { person: 1 } }, proposer: undefined }), reader()],
	["an origin by both", card({ origin: { projectId, team: "t-api", by: { ...byApi, person: true } } }), reader()],
	["an origin's conversation not a number", card({ origin: { projectId, team: "t-api", by: { agentId: "api", conversationId: "3" } } }), reader()],
	["an origin's conversation zero", byAgent("api", [0]), reader()],
	["an agent's origin whose conversation does not resolve", card({ proposer: undefined }), reader()],
	["the person's origin with a proposer beside it", card({ origin: { projectId, team: "t-api", by: { person: true } } }), reader()],
	["a proposer that runs as another agent", card({ proposer: { projectId, agentId: "forge", chain: [3] } }), reader()],
	["a proposer of another project", card({ proposer: { projectId: "other", agentId: "api", chain: [3] } }), reader()],
	["a proposer's chain from another conversation", card({ proposer: { projectId, agentId: "api", chain: [4] } }), reader()],
	["a proposer's chain with a loop", byAgent("forge", [14, 3, 14]), reader()],
	["a proposer's chain that is not a list", card({ proposer: { projectId, agentId: "api", chain: damaged("3") } }), reader()],
	["a proposer with a field more", card({ proposer: { projectId, agentId: "api", chain: [3], frame: 2 } }), reader()],
	// The team it is for.
	["a team that does not resolve", card({ target: undefined }), reader()],
	["a path to another team than the origin's", card({ target: { projectId, path: ["t-web", "t-feedback"] } }), reader()],
	["a path of another project", card({ target: { projectId: "other", path: ["t-web", "t-api"] } }), reader()],
	["a path with a team twice", card({ target: { projectId, path: ["t-web", "t-api", "t-web", "t-api"] } }), reader()],
	["a path through the top", card({ target: { projectId, path: [projectId, "t-web", "t-api"] } }), reader()],
	["a path with an empty team", card({ target: { projectId, path: ["", "t-api"] } }), reader()],
	["a card for the top, which nothing is above", byPerson(projectId, []), topReader],
	// Who reads.
	["Teams off", card(), reader({ on: false })],
	["not the current conversation", card(), reader({ current: false })],
	["a watcher", card(), reader({ watcher: true })],
	["a watcher as the reader, even for the person's card", byPerson("t-feedback", ["t-web", "t-feedback"]), reader({ watcher: true })],
	["a reader of another project", card(), reader({ projectId: "other" })],
	["a reader with no agent", card(), reader({ agentId: "" })],
	["a reader with no conversation", card(), reader({ conversationId: undefined })],
	["a reader with no chain", card(), reader({ chain: [] })],
	["a reader whose chain is another conversation's", card(), reader({ chain: [7] })],
	["a reader with no earlier conversations read", card(), reader({ earlier: undefined })],
	["a reader whose earlier conversations are damaged", card(), reader({ earlier: ["200"] })],
	["a reader naming the top as a team", card(), reader({ team: projectId })],
	["the card's own team's lead", card(), apiReader],
	["a sibling team's lead", card(), reader({ team: "t-feedback", agentId: "feedback", conversationId: 4, chain: [4], earlier: [] })],
	["a lead further up", card(), topReader],
	["a lead further up, for a deeper card", card({ origin: { projectId, team: "t-db", by: { person: true } }, target: { projectId, path: ["t-web", "t-api", "t-db"] }, proposer: undefined }), reader()],
	["a lead below", webCard({ person: true }, null), apiReader],
	// The proposer and every run speaking as it.
	["its proposer, by agent", byAgent("web", [2]), reader()],
	["its proposer's agent in another conversation", byAgent("web", [50]), reader()],
	["its proposer, by conversation run as another agent", byAgent("forge", [2]), reader()],
	["a sub-chat of the reader proposed", byAgent("forge", [14, 2]), reader()],
	["a sub-chat's sub-chat of the reader proposed", byAgent("forge", [16, 14, 2]), reader()],
	["the reader's place proposed before Start fresh", byAgent("old-web", [200]), reader()],
	["a sub-chat of the reader's earlier conversation proposed", byAgent("forge", [15, 200]), reader()],
	["the reader is a sub-chat of the proposer", byAgent("api", [3]), reader({ conversationId: 17, chain: [17, 3] })],
	["the orchestrator proposed for t-web", webCard({ agentId: "p", conversationId: 1 }, [1], "p"), topReader],
	["the orchestrator proposed before Start fresh", webCard({ agentId: "old-p", conversationId: 100 }, [100], "old-p"), topReader],
	["a plan's item inherited the reader's proposal", byAgent("web", [2], { kind: "teamPlanItem", id: "n41" }), reader()],
];
for (const [name, facts, by] of hidden) {
	test(`hidden: ${name}`, () => {
		assert.equal(personOnlyCardFor(facts, by), undefined);
	});
}

test("damaged facts that throw, or are not objects, are hidden rather than thrown", () => {
	const throwing = new Proxy(card({ id: "n13" }), { get: (target, key) => { if (key === "origin") throw new Error("damaged"); return Reflect.get(target, key); } });
	assert.equal(personOnlyCardFor(throwing, reader()), undefined);
	for (const value of [undefined, null, "n12", [card()]]) {
		assert.equal(personOnlyCardFor(damaged(value), reader()), undefined);
		assert.equal(personOnlyCardFor(card(), damaged(value)), undefined);
	}
	assert.deepEqual(personOnlyCardsFor(damaged(undefined), reader()), []);
	assert.deepEqual(personOnlyCardsFor([card(), throwing, damaged(null)], reader()), [{ id: "n12", kind: "teamSettings" }]);
});

test("a list keeps only what may be shown, as id and kind, before anything is counted", () => {
	const cards = [
		card({ id: "n3", kind: "teamRule" }), byAgent("web", [2], { id: "n4" }), card({ id: "n5", pending: false }),
		card({ id: "n6", kind: "lookOver", origin: undefined }), byPerson(), card({ id: "n7", kind: "question" }),
		card({ id: "n8" }), card({ id: "n8", kind: "teamRemoval" }),
	];
	const rows = personOnlyCardsFor(cards, reader());
	assert.deepEqual(rows, [{ id: "n3", kind: "teamRule" }, { id: "n12", kind: "teamSettings" }], "an id given twice is conflicting: neither is shown");
	assert.equal(rows.length, 2);
	assert.ok(rows.every((row) => !cards.includes(row as never)), "new rows, not the facts");
	assert.doesNotMatch(JSON.stringify(rows), /origin|proposer|target|pending|read|t-api|\bapi\b/);
	for (const by of [reader({ watcher: true }), apiReader, topReader, reader({ on: false })]) assert.deepEqual(personOnlyCardsFor(cards, by), []);
});

test("the facts gate a read alone: a shown card is still refused to a lead's answer with the words it had", () => {
	assert.deepEqual(personOnlyCardFor(card({ kind: "teamRule" }), reader()), { id: "n12", kind: "teamRule" });
	const need = { ...question(worker([web, api])), kind: "teamRule", named: "a proposed team rule" };
	assert.equal(leadNeedRefusal(id, webLead, need), "n12 is a proposed team rule: only the person answers it.");
});

// The real Needs and Teams code, with a serial rollback-capable document store and real Inbox. No feature cutover.
test("unwired Teams Needs you", async (t) => {
	const ctx = BACKGROUND_CONTEXT;
	const project = (id: string, conversation: number): Project => ({
		id, conversation, earlier: [], name: id, folder: null, repository: null, orchestratorId: id, settings: defaultProjectSettings("new"), createdAt: 1, updatedAt: 1,
	});
	const agent = (id: string, name: string, projectId = "p") => ({ id, name, projectId });
	const meta = (agentId: string, more: Partial<Meta> = {}): Meta => ({ agentId, projectId: "p", access: "ask", title: agentId, createdAt: 1, updatedAt: 1, ...more });
	const agents = { p: agent("p", "Top profile"), flat: agent("flat", "Flat", "flat"), web: agent("web", "Unconfirmed profile"), api: agent("api", "Not a breadcrumb"), forge: agent("forge", "Forge"), feedback: agent("feedback", "Watcher profile") };
	const conversations = { 1: meta("p"), 2: meta("web"), 3: meta("api"), 4: meta("feedback"), 14: meta("forge", { parent: 2, subChatTask: 902 }), 15: meta("forge", { parent: 1, version: true }), 16: meta("feedback"), 20: meta("flat", { projectId: "flat" }), 21: meta("flat", { projectId: "flat", parent: 20 }) };
	const team = (id: string, lead: string, above: string, conversation: number, confirmedName?: string): Team & { confirmedName?: string } => ({
		id, projectId: "p", lead, above, conversation, earlier: [], list: "above", madeBy: { kind: "person" }, createdAt: 1, updatedAt: 1,
		withoutAsking: { ...Object.fromEntries(SWITCH_NAMES.map((name) => [name, false])), answerQuestions: true } as Team["withoutAsking"],
		...(confirmedName === undefined ? {} : { confirmedName }),
	});
	const tree = {
		preview: { on: false }, projects: { p: { teams: { "t-web": team("t-web", "web", "p", 2, "Web"), "t-api": team("t-api", "api", "t-web", 3), "t-feedback": team("t-feedback", "feedback", "t-web", 4, "Feedback") }, members: { web: "t-web", api: "t-api", forge: "t-web", feedback: "t-feedback" }, news: {} as Record<string, News[]> } },
	};
	const projectsDoc = { projects: { p: project("p", 1), flat: project("flat", 20) }, news: {} as Record<string, News[]>, nextNews: 1 };
	const key = (token: { definition: { kind: string } }, id?: number) => `${token.definition.kind}${id === undefined ? "" : `:${id}`}`;
	let docs: Record<string, any> = { "pi2.teams": tree, "pi2.projects": projectsDoc, "pi2.agents": { agents }, "pi2.library": { conversations } };
	let chain = Promise.resolve();
	let beforeCommit: ((draft: typeof docs) => void) | undefined;
	const harness = {
		snapshot: async (token: Parameters<typeof key>[0]) => structuredClone(docs[key(token)]),
		commit<T>(edit: (tx: Tx) => Promise<T>): Promise<T> {
			const run = chain.then(async () => {
				const draft = structuredClone(docs);
				const value = await edit({
					hasDoc: async (token: SessionDocToken<JsonObject>) => {
						const definition = token.definition;
						if (definition.scope !== "session" || ("family" in definition && definition.family === true)) {
							throw new TypeError(`Tx.hasDoc() takes a session singleton, not ${definition.kind}`);
						}
						return Object.hasOwn(draft, key(token));
					},
					doc: async (token: Parameters<typeof key>[0] & { definition: { initial(): unknown } }, id?: number) => draft[key(token, id)] ??= token.definition.initial(),
				} as unknown as Tx);
				beforeCommit?.(draft);
				docs = draft;
				return value;
			});
			chain = run.then(() => {}, () => {});
			return run;
		},
		observeCommits: () => ({ detach() {} }),
	};
	const inbox = new Inbox();
	const engine = { harness: () => harness, context: () => ctx, agents: () => agents, library: () => ({ conversations }), broadcast: () => {}, log: () => {}, setting: () => undefined } as unknown as Engine;
	const host = { inbox, conversations: () => conversations, working: () => false } as unknown as Host;
	const baseFeature = needs(host, engine);
	const teamsFeature = teams(host, engine);
	await projects(host, engine).start!();
	await teamsFeature.start!();
	await baseFeature.start!();
	let readingWatcher: ((tx?: Tx) => void) | undefined;
	wireWatcher((id, tx) => { readingWatcher?.(tx); return id === "t-feedback"; });
	const base = baseFeature.tools![0]!;
	// The tool the needs feature registers as its team variant, the one the engine swaps in where teams are on.
	assert.deepEqual(baseFeature.teamTools?.map((tool) => tool.name), ["needs_you"]);
	const variant = baseFeature.teamTools![0]!;
	assert.equal(JSON.stringify(variant.parameters), JSON.stringify(teamsNeedsYouTool().parameters));
	const call = (tool: typeof variant, conversationId: number, callId: string, args: object = {}, taskId = 71) =>
		tool.execute({ action: "ask", question: "ASKER WORDS", ...args }, { conversationId, callId, taskId } as never, ctx);
	const needId = (result: Awaited<ReturnType<typeof call>>) => (result.details as { need: string }).need;
	const originDoc = () => docs["pi2.needs"]?.origins;
	const read = (id: string) => harness.commit((tx) => leadNeedIn(tx, id));
	const teamNews = (id: string): News[] => (id === "p" ? docs["pi2.projects"].news[id] : docs["pi2.teams"].projects.p.news[id]) ?? [];
	const setRun = (inputs: number[], taskId = 71) => { docs[key(LiveDoc, 14)] = { run: { inputs }, tools: [{ taskId }] }; };
	const setPreview = async (on: boolean) => { docs["pi2.teams"].preview.on = on; await teamsFeature.start!(); };

	await t.test("only the variant adds the contract sentence and one optional boolean; preview-off and flat output bytes are unchanged", async () => {
		const schema = structuredClone(variant.parameters) as { properties: Record<string, object> };
		assert.equal(variant.name, base.name);
		// Until a lead may answer for the person (#1381), the sentence promises nothing of it.
		assert.equal(variant.description, `${base.description}\nIn a project with teams, give for_person: true when only the person should answer, never a lead for them.`);
		assert.doesNotMatch(variant.description, /lead the person allowed|may answer .* for them/);
		assert.deepEqual(schema.properties.for_person, { type: "boolean", description: "For ask: true when only the person may answer it, never a lead for them. Default false" });
		delete schema.properties.for_person;
		assert.equal(JSON.stringify(schema), JSON.stringify(base.parameters));
		for (const [conversation, ref] of [[14, "off"], [20, "flat"]] as const) {
			if (ref === "flat") await setPreview(true);
			const expected = await call(base, conversation, ref);
			const inScope = (need: { conversationId: number }) => ref === "off" || need.conversationId === conversation;
			const wire = JSON.stringify(needItems().filter(inScope));
			assert.equal(JSON.stringify(await call(variant, conversation, ref, { for_person: true })), JSON.stringify(expected));
			assert.equal(JSON.stringify((await teamsNeedItems()).items.filter(inScope)), wire);
			const fresh = needId(await call(variant, conversation, `${ref}-fresh`, { for_person: true }));
			assert.equal((await read(fresh))?.asked, undefined);
			assert.equal(originDoc(), undefined);
		}
	});

	let liveId: string;
	let privateId: string;
	await t.test("put and status-only news commit once with the exact run and original quote permission", async () => {
		setRun([901, 903]); // 902 in Library is a newer hand-off; it is not an input of the run that is asking.
		const [first, replay] = await Promise.all([call(variant, 14, "live", { for_person: false }), call(variant, 14, "live", { for_person: true })]);
		liveId = needId(first);
		assert.deepEqual(first, replay);
		assert.equal((await read(liveId))?.asked, "needs_you");
		assert.equal((await read(liveId))?.forPerson, undefined);
		assert.equal((await read(liveId))?.submissionId, 901);
		assert.equal((await read(liveId))?.quoteTeam, "t-web");
		assert.deepEqual(teamNews("t-web").map(({ kind, text, ref }) => ({ kind, text, ref })), [
			{ kind: "need", text: "Forge's sub-chat 14 asked the person a question only the person answers.", ref: liveId },
		]);
		assert.deepEqual(teamNews("p"), []);
		await baseFeature.start!(); // Replay after a fresh reload doesn't stamp or publish again.
		assert.deepEqual(await call(variant, 14, "live"), first);
		assert.equal(teamNews("t-web").length, 1);
		privateId = needId(await call(variant, 14, "private", { choices: ["ONE", "TWO"], for_person: true }));
		assert.equal((await read(privateId))?.forPerson, true);
		assert.equal((await read(privateId))?.quoteTeam, undefined);
		assert.deepEqual(originDoc()[privateId], { asked: "needs_you", forPerson: true, submissionId: 901, news: { recipient: "t-web" } });
		assert.equal((await read(needId(await call(variant, 14, "old-task", {}, 70))))?.submissionId, undefined);
	});

	await t.test("Teams replay is scoped to the conversation and recorded asking run", async () => {
		const ask = async (conversation: number, for_person: boolean, task = 71) => needId(await call(variant, conversation, "reused", { for_person }, task));
		const first = await ask(14, false);
		const other = await ask(3, true);
		assert.notEqual(other, first);
		assert.equal((await read(other))?.forPerson, true);
		setRun([904], 72);
		try {
			const next = await ask(14, true, 72);
			assert.notEqual(next, first);
			assert.equal((await read(first))?.submissionId, 901);
			assert.equal((await read(next))?.submissionId, 904);
			assert.equal((await read(next))?.forPerson, true);
			assert.equal(await ask(14, false, 72), next);
			assert.equal((await read(next))?.forPerson, true);
			assert.deepEqual(teamNews("t-web").slice(-3).map((item) => item.ref), [first, other, next]);
		} finally {
			setRun([901, 903]);
		}
		const put = (conversationId: number) => harness.commit((tx) => putTeamNeed(tx, { kind: "question", question: "not the tool", projectId: "p", conversationId, callId: "producer" }));
		const card = await put(14);
		const another = await put(3);
		assert.notEqual(another.id, card.id);
		assert.deepEqual(await put(14), card);
		assert.deepEqual(teamNews("t-web").slice(-2).map((item) => item.ref), [card.id, another.id]);
	});

	await t.test("status from each supported stored kind goes only to the nearest lead; legacy and present never gain provenance", async () => {
		const person = { projectId: "p", conversationId: 3, callId: null };
		const present = await harness.commit((tx) => putTeamNeed(tx, { ...person, kind: "decision", question: "PRESENT WORDS", choices: [{ id: "c1", label: "CHOICE WORDS" }], words: true, presentation: { conversationId: 3, presentation: "display", version: 1 } }));
		await harness.commit(async (tx) => {
			await putTeamNeed(tx, { ...person, kind: "rule", text: "RULE WORDS", why: "WHY WORDS", binds: "everyone" });
			await putTeamNeed(tx, { ...person, kind: "reach", change: { summary: "REACH WORDS", target: { kind: "project" }, fields: [], op: {} }, why: null });
			await putTeamNeed(tx, { ...person, kind: "limit", start: { input: "LIMIT WORDS" } as never, limit: { id: "reading" } as never });
		});
		assert.equal((await read(present.id))?.asked, undefined);
		assert.equal((await read(present.id))?.quoteTeam, undefined);
		assert.equal((await read(needId(await call(base, 14, "legacy"))))?.asked, undefined);
		assert.equal((await read(needId(await call(variant, 14, "off"))))?.asked, undefined, "a replay cannot upgrade a pre-Teams ask");
		const watch = needId(await call(variant, 4, "watcher"));
		const directlyUnder = needId(await call(variant, 3, "lead"));
		assert.equal((await read(watch))?.quoteTeam, undefined);
		assert.equal((await read(directlyUnder))?.quoteTeam, "t-web");
		assert.deepEqual(teamNews("t-web").map((item) => item.text).slice(-6), [
			"t-api asked the person a question only the person answers.", "t-api proposed a rule to the person.",
			"t-api asked the person for more reach.", "t-api is held by the project's limit.",
			"Feedback asked the person a question.", "t-api asked the person a question only the person answers.",
		]);
		assert.ok(!JSON.stringify(originDoc()).includes(" WORDS"));
		assert.deepEqual(teamNews("p"), []);
		const toTop = needId(await call(variant, 2, "to-top"));
		assert.deepEqual(teamNews("p").map(({ ref, text }) => ({ ref, text })), [{ ref: toTop, text: "Web asked the person a question only the person answers." }]);
		assert.equal((await read(toTop))?.quoteTeam, undefined);
	});

	await t.test("framing is engine-owned for all built-ins, using the original Inbox conversation rather than its display chat", async () => {
		const wait = (id: string, item: Partial<InboxItem>) => inbox.ask({ id, conversationId: 15, callId: id, kind: "question", tool: "ask_user", arguments: { command: "ARGUMENT WORDS" }, question: "INBOX WORDS", createdAt: 1, ...item }, { memo: async () => undefined } as never, ctx);
		const ready = new Promise<void>((resolve) => {
			inbox.onChange = () => { if (inbox.list().length === 4) resolve(); };
		});
		const pending = [wait("101", { kind: "approval" }), wait("102", {}), wait("103", { choices: [{ id: "c1", label: "choice" }], conversationId: 4 }), wait("104", { conversationId: 16 })];
		try {
			await ready;
			const legacy = needItems();
			const { items } = await teamsNeedItems();
			const byId = (id: string) => items.find((need) => need.id === id)!;
			for (const id of ["101", "102"]) {
				assert.equal(byId(id).conversationId, 1);
				assert.deepEqual(byId(id).askedIn, { team: "t-web", line: "Web › Forge", watcher: false });
				assert.equal((await read(id))?.conversationId, 15);
			}
			assert.deepEqual(byId("103").askedIn, { team: "t-feedback", line: "Web › Feedback", watcher: true });
			assert.deepEqual(byId("104").askedIn, { team: "t-feedback", line: "Web › Feedback", watcher: false });
			assert.deepEqual(byId(privateId).askedIn, { team: "t-web", line: "Web › Forge", watcher: false });
			for (const kind of ["decision", "rule", "reach", "limit"]) {
				assert.deepEqual(items.find((need) => need.kind === kind && need.conversationId === 3)?.askedIn, { team: "t-api", line: "Web › t-api", watcher: false });
			}
			assert.deepEqual(byId(liveId).askedIn, { team: "t-web", line: "Web › Forge", watcher: false });
			assert.deepEqual(items.map(({ askedIn: _, ...row }) => row), legacy);
			assert.equal(JSON.stringify(teamNews("t-web")).includes("ARGUMENT WORDS"), false);
			const topId = needId(await call(variant, 1, "top"));
			assert.equal(Object.hasOwn((await teamsNeedItems()).items.find((item) => item.id === topId)!, "askedIn"), false);
		} finally {
			for (const id of ["101", "102", "103", "104"]) inbox.answer(id, "fixture");
			await Promise.all(pending);
		}
	});

	await t.test("placement requires the original recipient and fresh eligibility; a new run or revoked switch cannot quote", async () => {
		const quote = (id: string, conversation: number) => harness.commit(async (tx) => {
			const need = await leadNeedIn(tx, id);
			const by = await leadAnswerSiteIn(tx, conversation);
			const recipient = by?.team?.id ?? by?.projectId;
			return recipient !== undefined && need?.quoteTeam === recipient && leadNeedRefusal(id, by, need) === undefined
				? ((await needsIn(tx)).items[id] as { question: string }).question : undefined;
		});
		assert.equal(await quote(liveId, 2), "ASKER WORDS");
		assert.equal(await quote(liveId, 1), undefined);
		setRun([999, 901]);
		assert.equal(await quote(liveId, 2), undefined);
		setRun([901]);
		docs["pi2.teams"].projects.p.teams["t-web"].withoutAsking.answerQuestions = false;
		assert.equal(await quote(liveId, 2), undefined);
		const initiallyOff = needId(await call(variant, 14, "revoked"));
		docs["pi2.teams"].projects.p.teams["t-web"].withoutAsking.answerQuestions = true;
		assert.equal(await quote(initiallyOff, 2), undefined);
		assert.equal(await quote(liveId, 2), "ASKER WORDS");
	});

	await t.test("rollback and both removal paths keep provenance in lockstep with the stored card", async () => {
		const before = structuredClone(docs);
		const id = `n${before["pi2.needs"].next}`;
		beforeCommit = (draft) => {
			assert.equal(draft["pi2.needs"].items[id].callId, "rollback");
			assert.equal(draft["pi2.needs"].origins[id].asked, "needs_you");
			assert.equal(draft["pi2.teams"].projects.p.news["t-web"].at(-1).ref, id);
			throw new Error("fixture rollback");
		};
		try { await assert.rejects(call(variant, 14, "rollback"), /fixture rollback/); } finally { beforeCommit = undefined; }
		assert.deepEqual(docs, before);
		assert.equal(await read("__proto__"), undefined);
		const taken = needId(await call(variant, 14, "taken"));
		onAnswer("question", async () => { throw new Error("handler rollback"); });
		await assert.rejects(claim(taken, { kind: "question", text: "answer" }), /handler rollback/);
		assert.equal((await read(taken))?.asked, "needs_you");
		onAnswer("question", async () => undefined);
		await claim(taken, { kind: "question", text: "answer" });
		assert.equal(await read(taken), undefined);
		assert.equal(originDoc()[taken], undefined);
		await call(variant, 14, "withdraw", { action: "withdraw", id: privateId });
		assert.equal(await read(privateId), undefined);
		assert.equal(originDoc()[privateId], undefined);
		assert.ok(teamNews("t-web").some((item) => item.ref === taken), "a kept status is harmless without a live card");
	});

	await t.test("keep retains provenance, re-ask stamps anew, and legacy reads do not expose it", async () => {
		const kept = needId(await call(variant, 14, "kept", { for_person: true }));
		const origin = structuredClone(originDoc()[kept]);
		assert.equal(origin.forPerson, true);
		onAnswer("question", async () => ({ keep: true }));
		await claim(kept, { kind: "question", text: "answer" });
		assert.deepEqual(originDoc()[kept], origin);
		const fresh = needId(await call(variant, 14, "private", { choices: ["NEW ONE", "NEW TWO"], for_person: false }));
		assert.notEqual(fresh, privateId);
		assert.equal((await read(fresh))?.asked, "needs_you");
		assert.equal((await read(fresh))?.forPerson, undefined);
		const listed = await call(variant, 14, "read", { action: "list" });
		const legacy = needItems();
		assert.match(JSON.stringify(listed.output), new RegExp(fresh));
		assert.ok(legacy.some((card) => card.id === kept));
		for (const value of [listed, legacy]) assert.doesNotMatch(JSON.stringify(value), /\b(origins|asked|forPerson|submissionId|recipient|quoteTeam)\b/);
	});

	await t.test("a registered kind gets no unsupported status even for a watcher, and cannot supply its own frame", async () => {
		defineNeedKind("lookOver", {
			named: "a proposal",
			check: (value): value is { kind: "lookOver"; accept: boolean } => value.kind === "lookOver" && typeof value.accept === "boolean",
			item: (data) => ({ proposal: data.proposal, askedIn: { team: "forged", line: "forged", watcher: false } }),
		});
		const before = structuredClone(teamNews("t-web"));
		const put = (conversationId: number) => harness.commit((tx) => putTeamNeed(tx, { kind: "lookOver", projectId: "p", conversationId, callId: null, data: { proposal: "OUTSIDE WORDS" } }));
		const watched = await put(4);
		const top = await put(1);
		await baseFeature.start!();
		const { registered } = await teamsNeedItems();
		assert.deepEqual(registered.find((card) => card.id === watched.id)?.askedIn, { team: "t-feedback", line: "Web › Feedback", watcher: true });
		assert.equal(Object.hasOwn(registered.find((card) => card.id === top.id)!, "askedIn"), false);
		assert.deepEqual(teamNews("t-web"), before);
	});

	// #1383 (#1622's review): what a paired device is sent of Needs you, the `needs` event's projection and the pushes' gate
	// (`needSeen` is `deviceSeesNeedItem`, pushes.ts), and the sight `claim` proves of a device's answer (`deviceSeesNeedIn`,
	// the one `needs.answer`, `inbox.decide` and `inbox.answer` give) agree card by card on the same stored cards. The
	// projection reads the loaded documents, the proof the commit, so each state is stored and loaded before it is read.
	await t.test("a paired device's sight of the same cards: the needs projection, the push gate and claim's proof agree", async () => {
		// Every document as it was, to put back whole: the tests after this one see none of its cards or teams.
		const before = structuredClone(docs);
		const tree = () => docs["pi2.teams"].projects.p;
		tree().teams["t-api"].list = "own";
		tree().teams["t-gone"] = { ...team("t-gone", "api", "p", 3), list: "own", removedAt: 1 };
		const hold = (callId: string, list: string, projectId = "p", conversationId = 3) => harness.commit((tx) => putTeamNeed(tx, {
			projectId, conversationId, callId, kind: "limit", start: { input: "LIMIT WORDS", list } as never, limit: { id: "reading" } as never,
		}));
		const visible = (await hold("sight-visible", "pi2:t-api")).id;
		const removed = (await hold("sight-removed", "pi2:t-gone")).id;
		const projectList = (await hold("sight-project", "pi2:p")).id;
		// What cannot be resolved is seen by none of the three, in every state (#1631's read, T2): a team list of no team there
		// is, the visible team's list on a card of another project, and that list on a card whose project is not text, as a
		// damaged document could hold it.
		const ofNoTeam = (await hold("sight-no-team", "pi2:t-00000000-0000-4000-8000-000000000000")).id;
		const ofAnother = (await hold("sight-another", "pi2:t-api", "flat", 20)).id;
		const notText = (await hold("sight-not-text", "pi2:t-api")).id;
		docs["pi2.needs"].items[notText].projectId = 7;
		// The visible team's list on a card whose own project is null or absent, of a conversation in the project that has that
		// list: framing must not lend it the conversation's project, or the projection and the pushes would show what claim
		// answers as gone. No valid put makes one (a stored card's project is always text); a damaged document could.
		const nullProject = (await hold("sight-null-project", "pi2:t-api")).id;
		docs["pi2.needs"].items[nullProject].projectId = null;
		const absentProject = (await hold("sight-absent-project", "pi2:t-api")).id;
		delete docs["pi2.needs"].items[absentProject].projectId;
		const unresolved = [ofNoTeam, ofAnother, notText, nullProject, absentProject];
		// Controls: with no project of their own, a limit on the project's own list and an ordinary card still borrow their
		// conversation's project, and are seen in every state, as before.
		const projectListNull = (await hold("sight-project-null", "pi2:p")).id;
		docs["pi2.needs"].items[projectListNull].projectId = null;
		const projectListAbsent = (await hold("sight-project-absent", "pi2:p")).id;
		delete docs["pi2.needs"].items[projectListAbsent].projectId;
		const ordinary = (await harness.commit((tx) => putTeamNeed(tx, { kind: "question", question: "ORDINARY WORDS", projectId: "p", conversationId: 3, callId: "sight-ordinary" }))).id;
		docs["pi2.needs"].items[ordinary].projectId = null;
		const borrowing = [projectListNull, projectListAbsent];
		const held = [visible, removed, projectList, ...borrowing, ...unresolved];
		await baseFeature.start!();
		// The Mac still lists every one of them; only the damaged team-list cards are framed with no project.
		const framed = Object.fromEntries(needItems().map((item) => [item.id, item.projectId]));
		assert.deepEqual([visible, removed, projectList, ...borrowing, ordinary, ...unresolved].map((id) => framed[id]), ["p", "p", "p", "p", "p", "p", "p", "flat", 7, null, null]);
		const sight = async () => {
			const items = needItems();
			const sent: { event: string; items: NeedItem[] } = { event: "needs", items: structuredClone(items) };
			teamsFieldsForDevice(sent);
			const projected = new Set(sent.items.map((item) => item.id));
			const pushed = Object.fromEntries(items.map((item) => [item.id, deviceSeesNeedItem(item)]));
			const proved = await harness.commit(async (tx) => {
				const out: Record<string, boolean> = {};
				for (const need of Object.values((await needsIn(tx)).items)) out[need.id] = await deviceSeesNeedIn(tx, need);
				return out;
			});
			assert.deepEqual(Object.keys(proved).sort(), items.map((item) => item.id).sort(), "the Mac's items are the stored cards, one for one");
			assert.ok(held.every((id) => Object.hasOwn(pushed, id)));
			assert.deepEqual(pushed, Object.fromEntries(items.map((item) => [item.id, projected.has(item.id)])), "the push gate keeps what the projection sends");
			assert.deepEqual(proved, pushed, "claim's proof sees what the device is sent, card by card");
			return pushed;
		};
		const seenBy: [string, boolean][] = [];
		const proof: NeedDeviceProof = {
			device: "phone",
			standingIn: async () => undefined,
			seesIn: async (tx, need) => {
				const seen = await deviceSeesNeedIn(tx, need);
				seenBy.push([need.id, seen]);
				return seen;
			},
		};
		// No limit's handler in this fixture: a card the proof sees reaches it and is refused for that, and stays.
		const unhandled = "pi² cannot act on an answer to a start held back by a limit yet";
		const leave = async (id: string) => claim(id, { kind: "limit", start: false }, proof).then(() => "taken", (error: Error) => error.message);
		const states: [string, () => void, boolean, boolean][] = [
			["preview on", () => { docs["pi2.teams"].preview.on = true; }, true, false],
			["preview off", () => { docs["pi2.teams"].preview.on = false; }, false, false],
			["preview on, the visible list's team removed", () => { docs["pi2.teams"].preview.on = true; tree().teams["t-api"].removedAt = 1; }, false, false],
		];
		try {
			for (const [state, set, visibleSeen, removedSeen] of states) {
				set();
				await teamsFeature.start!();
				const seen = await sight();
				const expected = Object.fromEntries(Object.keys(seen).map((id) => [id, id === visible ? visibleSeen : id === removed ? removedSeen : !unresolved.includes(id)]));
				assert.deepEqual(seen, expected, `${state}: only the team lists' cards follow the teams, and what cannot be resolved is not seen; every other card, a limit on the project's own list among them, is seen`);
				seenBy.length = 0;
				const answered: string[] = [];
				for (const id of held) answered.push(await leave(id));
				assert.deepEqual(answered, [visibleSeen ? unhandled : gone, removedSeen ? unhandled : gone, unhandled, unhandled, unhandled, gone, gone, gone, gone, gone], `${state}: claim refuses as gone exactly what the device is not sent`);
				assert.equal(seen[ordinary], true, `${state}: an ordinary card with no project of its own is still sent`);
				assert.deepEqual(seenBy, held.map((id) => [id, seen[id]]), `${state}: claim asked the proof of the same cards, and was answered as the device is sent`);
				assert.ok(held.every((id) => needItems().some((item) => item.id === id)), `${state}: nothing taken`);
			}
		} finally {
			docs = before;
			await teamsFeature.start!();
			await baseFeature.start!();
		}
		assert.ok(!held.some((id) => needItems().some((item) => item.id === id)), "put back: none of its cards is left");
	});

	await t.test("one projection reads one side of a concurrent team move", async () => {
		const version = needId(await call(variant, 15, "move-version"));
		let move: Promise<void> | undefined;
		const reads = new Set<Tx | undefined>();
		readingWatcher = (tx) => {
			reads.add(tx);
			move ??= harness.commit(async (moving) => { (await moving.doc(Teams)).projects.p!.members.forge = "t-api"; });
		};
		const pair = (items: ReturnType<typeof needItems>) => [liveId, version].map((id) => items.find((item) => item.id === id)?.askedIn?.line);
		try {
			assert.deepEqual(pair((await teamsNeedItems()).items), ["Web › Forge", "Web › Forge"]);
			assert.equal(reads.size, 1);
			assert.ok(!reads.has(undefined));
		} finally {
			readingWatcher = undefined;
			await move;
			await teamsFeature.start!();
		}
		assert.deepEqual(pair((await teamsNeedItems()).items), ["Web › t-api › Forge", "Web › t-api › Forge"]);
	});
	await t.test("a worker's ask with Teams off or in a flat project keeps only its exact run, and grants no lead authority", async () => {
		const origin = (id: string) => originDoc()?.[id];
		const live = (conversation: number, inputs: number[]) => { docs[key(LiveDoc, conversation)] = { run: { inputs }, tools: [{ taskId: 71 }] }; };
		await setPreview(false);
		setRun([901, 903]);
		const off = needId(await call(base, 14, "p3b-off"));
		const offDecision = needId(await call(variant, 14, "p3b-off-d", { choices: ["ONE", "TWO"], for_person: true }));
		for (const id of [off, offDecision]) assert.deepEqual(origin(id), { submissionId: 901 });
		assert.equal(needId(await call(base, 14, "p3b-off")), off, "the same call in the same run finds its card");
		setRun([905], 72);
		const fresh = needId(await call(base, 14, "p3b-off", {}, 72));
		assert.notEqual(fresh, off, "a new run reusing a call id asks anew");
		assert.deepEqual(origin(fresh), { submissionId: 905 });
		assert.equal(origin(needId(await call(base, 14, "p3b-none", {}, 70))), undefined, "no live evidence, no run");
		const before = structuredClone(docs);
		beforeCommit = (draft) => {
			assert.ok(Object.values(draft["pi2.needs"].origins).some((one) => JSON.stringify(one) === '{"submissionId":905}'));
			throw new Error("fixture rollback");
		};
		try { await assert.rejects(call(base, 14, "p3b-rollback", {}, 72), /fixture rollback/); } finally { beforeCommit = undefined; }
		assert.deepEqual(docs, before);
		await setPreview(true);
		live(21, [950]);
		live(20, [960]);
		const flat = needId(await call(variant, 21, "p3b-flat", { for_person: true }));
		const flatDecision = needId(await call(base, 21, "p3b-flat-d", { choices: ["ONE", "TWO"] }));
		for (const id of [flat, flatDecision]) assert.deepEqual(origin(id), { submissionId: 950 });
		assert.equal(origin(needId(await call(variant, 20, "p3b-top"))), undefined, "not a worker: put as before");
		for (const id of [off, flat]) assert.equal((await read(id))?.asked, undefined);
		assert.match(await harness.commit(async (tx) => leadNeedRefusal(off, await leadAnswerSiteIn(tx, 3), await leadNeedIn(tx, off))) ?? "", /not put with needs_you/);
		const news = JSON.stringify([docs["pi2.projects"].news, docs["pi2.teams"].projects.p.news]);
		for (const id of [off, offDecision, fresh, flat, flatDecision]) assert.ok(!news.includes(`"${id}"`), "no status news without Teams");
		const wire = JSON.stringify([needItems(), await teamsNeedItems(), news, await call(variant, 21, "p3b-list", { action: "list" })]);
		assert.doesNotMatch(wire, /origins|submissionId|\b9(01|05|50)\b/);
		await call(variant, 14, "p3b-w", { action: "withdraw", id: offDecision });
		onAnswer("question", async () => undefined);
		await claim(off, { kind: "question", text: "answer" });
		for (const id of [off, offDecision]) assert.equal(origin(id), undefined);
		assert.deepEqual(origin(fresh), { submissionId: 905 });
		setRun([901]);
	});
});
