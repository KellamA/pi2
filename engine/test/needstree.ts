import assert from "node:assert/strict";
import { test } from "node:test";
import { askedInOf, leadNeedRefusal, needStatus, type LeadNeed, type NeedAnswerSite, type NeedAsker } from "../src/needstree.ts";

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
const noProvenance = `${id} was not put with needs_you: only the person answers it.`;
const off = (name: string) => `Answering for the person is off for ${name}: ${id} waits for the person.`;

// These callers apply the same predicate. Fresh facts at claim time, not a listing result, grant permission.
const listed = (by: NeedAnswerSite | undefined, need: LeadNeed | undefined) => leadNeedRefusal(id, by, need) === undefined;
const claimRefusal = (by: NeedAnswerSite | undefined, need: LeadNeed | undefined) => leadNeedRefusal(id, by, need);

test("only a current, proven answering site may list or claim", () => {
	assert.equal(leadNeedRefusal(undefined, undefined, undefined), "Name the item to answer: need, as n12.");
	assert.equal(leadNeedRefusal("   ", webLead, webQuestion), "Name the item to answer: need, as n12.");
	assert.equal(claimRefusal(site(web, false), undefined), "This is no longer waiting: it was answered or withdrawn.");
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
	assert.equal(claimRefusal(webLead, question(worker([api]))), notYours);
	assert.equal(claimRefusal(webLead, question(worker([web], api.id))), notYours);
	assert.equal(claimRefusal(webLead, question(worker([api], web.id))), notYours);
	assert.equal(claimRefusal(webLead, question({ ...worker([web]), projectId: "other" })), notYours);
	assert.equal(claimRefusal(webLead, { ...webQuestion, projectId: "other" }), notYours);
	assert.equal(claimRefusal(webLead, { ...webQuestion, asker: undefined }), notYours);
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
	assert.equal(claimRefusal(webLead, { ...sibling, kind: "reach", named: "a request for more reach" }), "n12 is a request for more reach: only the person answers it.");
	assert.equal(claimRefusal(webLead, { ...sibling, asked: undefined }), "n12 was not put with needs_you: only the person answers it.");
	const siblingWatcher = question(lead([feedback], true, true));
	assert.equal(claimRefusal(webLead, siblingWatcher), "n12 was not asked in your team: only the person answers it.");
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
