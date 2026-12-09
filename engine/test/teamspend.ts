import assert from "node:assert/strict";
import { test } from "node:test";
import type { Amount } from "../src/projectspend.ts";
import { projectTeamSpend, type SpendDelta, type SpendTeam } from "../src/teamspend.ts";

const day = "2026-12-09";
const project = "p-shop";
const top = Object.freeze({ id: project, above: null, lead: "orchestrator" });
const web = Object.freeze({ id: "t-web", above: project, lead: "web" });
const mobile = Object.freeze({ id: "t-mobile", above: web.id, lead: "mobile" });
const api = Object.freeze({ id: "t-api", above: project, lead: "api" });
const tree: readonly SpendTeam[] = Object.freeze([mobile, api, top, web]);
const amount = (cost: number, tokens: number): Amount => ({ cost, tokens });
const bucket = (own: Amount, total: Amount = own) => ({ own, total });

function spend(key: string, cost: number, tokens: number, teamId?: string, agentId?: string): SpendDelta {
	return Object.freeze({ key, projectId: project, day, teamId, agentId, amount: Object.freeze(amount(cost, tokens)) });
}

function rollUp(deltas: readonly SpendDelta[], options: {
	tree?: readonly SpendTeam[]; counted?: readonly SpendDelta[]; projectId?: string; day?: string;
} = {}) {
	const projectId = options.projectId ?? project;
	const readingDay = options.day ?? day;
	const row = projectTeamSpend(projectId, readingDay, options.tree ?? tree, deltas);
	const charged = options.counted ?? deltas;
	const topTotal = row.teams[projectId]?.total ?? amount(0, 0);
	assert.equal(row.day, readingDay);
	assert.deepEqual(amount(topTotal.cost + row.unattributed.cost, topTotal.tokens + row.unattributed.tokens), amount(
		charged.reduce((sum, delta) => sum + delta.amount.cost, 0),
		charged.reduce((sum, delta) => sum + delta.amount.tokens, 0),
	), "top total plus unattributed must equal the charged cost and tokens");
	return row;
}

test("rolls up own and descendant costs and tokens once and leads are a view of agents", () => {
	const deltas = Object.freeze([
		spend("1:1", 0.25, 7, project, "orchestrator"),
		spend("2:1", 1, 11, web.id, "web"),
		spend("3:1", 2, 13, web.id, "worker"), // The sub-chat's own usage, not a second charge to its parent.
		spend("2:2", 0.5, 17, web.id, "web"), // A summary is another delta of the same conversation.
		spend("4:1", 4, 19, mobile.id, "mobile"),
		spend("5:1", 8, 23, web.id, "web"), // A look-over has its own usage identity, charged to the lead above.
		spend("6:1", 16, 29, api.id, "api"),
	]);
	const row = rollUp(deltas);
	assert.deepEqual(row.teams, {
		[project]: bucket(amount(0.25, 7), amount(31.75, 119)),
		[web.id]: bucket(amount(11.5, 64), amount(15.5, 83)),
		[mobile.id]: bucket(amount(4, 19)),
		[api.id]: bucket(amount(16, 29)),
	});
	assert.deepEqual(row.agents, { orchestrator: amount(0.25, 7), web: amount(9.5, 51), worker: amount(2, 13), mobile: amount(4, 19), api: amount(16, 29) });
	assert.deepEqual(row.leads, { orchestrator: amount(0.25, 7), web: amount(9.5, 51), mobile: amount(4, 19), api: amount(16, 29) });
	assert.deepEqual(row.unattributed, amount(0, 0));
	assert.deepEqual(rollUp(deltas), row, "the projection leaves its inputs alone");
});

test("replaying a usage revision after a move charges it once", () => {
	const first = spend("1:1", 1, 7, web.id, "worker");
	const next = spend("1:2", 2, 11, api.id, "worker");
	const row = rollUp([first, next, { ...first }], { counted: [first, next] });
	assert.deepEqual(row.teams[web.id], bucket(amount(1, 7)));
	assert.deepEqual(row.teams[api.id], bucket(amount(2, 11)));
	assert.deepEqual(row.agents, { worker: amount(3, 18) });
});

test("the requested local day and charged project select the deltas through Join and reversal", () => {
	const source = "p-source";
	const sourceTop = { id: source, above: null, lead: "worker" };
	const before = { ...spend("9:1", 1, 5, source, "worker"), projectId: source };
	const after = spend("9:2", 2, 7, web.id, "worker");
	const yesterday = { ...spend("8:1", 4, 11, project, "orchestrator"), day: "2026-12-08" };
	const deltas = [before, after, yesterday];
	assert.deepEqual(rollUp(deltas, { counted: [after] }).teams[web.id], bucket(amount(2, 7)));
	assert.deepEqual(rollUp(deltas, { tree: [sourceTop], projectId: source, counted: [before] }).teams[source], bucket(amount(1, 5)));
	assert.deepEqual(rollUp(deltas, { day: yesterday.day, counted: [yesterday] }).teams[project], bucket(amount(4, 11)));
});

test("an agent who moves and becomes a lead does not move earlier spend", () => {
	const old = spend("2:1", 1, 7, web.id, "worker");
	const fresh = spend("7:1", 2, 11, api.id, "worker");
	const row = rollUp([old, fresh], { tree: [top, web, { ...api, lead: "worker" }] });
	assert.deepEqual(row.teams[web.id], bucket(amount(1, 7)));
	assert.deepEqual(row.teams[api.id], bucket(amount(2, 11)));
	assert.deepEqual(row.leads, { worker: amount(3, 18) });
});

test("only proven top placement goes to top; an unpinned owner and a side chat do not", () => {
	const row = rollUp([
		spend("1:1", 1, 7, project, "orchestrator"),
		spend("2:1", 2, 11, undefined, "orchestrator"),
		spend("3:1", 4, 13), // A side chat belongs to the project, not a team or an agent.
		spend("4:1", 8, 17, web.id), // A team id alone does not establish the charged owner.
	]);
	assert.deepEqual(row.teams[project], bucket(amount(1, 7)));
	assert.deepEqual(row.teams[web.id], bucket(amount(0, 0)));
	assert.deepEqual(row.agents, { orchestrator: amount(1, 7) });
	assert.deepEqual(row.unattributed, amount(14, 41));
});

test("removing a team leaves its spend and its disconnected descendant's at project level until Restore", () => {
	const deltas = [spend("2:1", 1, 7, web.id, "web"), spend("3:1", 2, 11, mobile.id, "mobile"), spend("4:1", 4, 13, api.id, "api")];
	const row = rollUp(deltas, { tree: [mobile, api, top] });
	assert.deepEqual(row.teams, { [project]: bucket(amount(0, 0), amount(4, 13)), [api.id]: bucket(amount(4, 13)) });
	assert.deepEqual(row.agents, { api: amount(4, 13) });
	assert.deepEqual(row.unattributed, amount(3, 18));
	const restored = rollUp(deltas);
	assert.deepEqual(restored.teams[web.id], bucket(amount(1, 7), amount(3, 18)));
	assert.deepEqual(restored.unattributed, amount(0, 0));
});

test("price corrections use the signed cost delta", () => {
	const row = rollUp([spend("2:1", 2, 11, web.id, "web"), spend("2:2", -0.5, 0, web.id, "web")]);
	assert.deepEqual(row.agents, { web: amount(1.5, 11) });
	assert.deepEqual(row.teams[web.id], bucket(amount(1.5, 11)));
});

test("without the requested top there is no live tree to attribute spend to", () => {
	const row = rollUp([spend("2:1", 1, 7, web.id, "web")], { tree: [mobile, web] });
	assert.deepEqual(row.teams, {});
	assert.deepEqual(row.agents, {});
	assert.deepEqual(row.unattributed, amount(1, 7));
});
