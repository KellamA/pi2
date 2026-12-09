// Piece 16(a), #1386: comparisons and projection alone. No engine, plan store or registration.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { MoveAuthority } from "../src/reach.ts";
import { planChange, projectTeamPlan, type TeamFields, type TeamPlanChange, type TeamPlanRow } from "../src/teamplans.ts";
import { TEAM_SWITCHES } from "../src/teams.ts";

type Comparison = Parameters<typeof planChange>[0];
type Entry = { [F in Comparison["field"]]: Omit<Extract<Comparison, { field: F }>, "target"> }[Comparison["field"]];
const target = "t-api";
const compare = (change: Entry) => planChange({ target, ...change });

if (false) {
	// These cases are checked by tsc, not sent to the comparison helper at runtime.
	// @ts-expect-error Own-data is not a plan field.
	const fields: TeamFields = { ownData: true };
	// @ts-expect-error A move's values are authority snapshots, not a destination id.
	planChange({ target, field: "move", before: null, after: "t-web" });
	// @ts-expect-error The suffix is a TeamSwitch, not an arbitrary key.
	planChange({ target, field: "withoutAsking.guessed", before: false, after: true });
	// @ts-expect-error Settings patches aren't comparison keys until split by individual switch.
	planChange({ target, field: "withoutAsking", before: null, after: { merge: true } });
	// @ts-expect-error A new engine's comparison always has a mark.
	const unmarked: TeamPlanChange = { target, field: "name", before: null, after: "API" };
	// @ts-expect-error Release refs aren't bare numbers: the same number can be on another list.
	planChange({ target, field: "release", before: null, after: { id: "r1", teamId: target, ref: 2, state: "pending" } });
	// @ts-expect-error A non-schedule adoption cannot carry held.
	planChange({ target, field: "adoption", before: null, after: { sourceProject: "p-api", destinationProject: "p-shop", kind: "agent", id: "a1", from: "p-api", to: "p-shop", held: true } });
	// @ts-expect-error A release never widens.
	const release: TeamPlanChange = { target, field: "release", before: null, after: null, widens: true };
	// @ts-expect-error An adoption never widens.
	const adoption: TeamPlanChange = { target, field: "adoption", before: null, after: null, widens: true };
	// @ts-expect-error An ended hand-off never widens.
	const ended: TeamPlanChange = { target, field: "endedHandoff", before: null, after: "h1", widens: true };
	void [fields, unmarked, release, adoption, ended];
}

test("settings use the engine's widening directions, not a supplied mark", () => {
	const examples: [Comparison, boolean][] = [
		[{ target, field: "answerQuestions", before: false, after: true }, true],
		[{ target, field: "wakeAbove", before: null, after: true }, false],
		[{ target, field: "wakeAbove", before: false, after: true }, true],
		[{ target, field: "lookOver", before: "turn", after: "person" }, false],
		[{ target, field: "lookOver", before: "person", after: "turn" }, true],
		[{ target, field: "startsFresh", before: { every: "day" }, after: null }, false],
		[{ target, field: "startsFresh", before: null, after: { every: "week" } }, true],
		[{ target, field: "folder", before: "/src", after: null }, false],
		[{ target, field: "folder", before: null, after: "/src" }, true],
		[{ target, field: "mcpServers", before: ["s1"], after: [] }, false],
		[{ target, field: "watcherTools", before: ["tool1"], after: ["tool1", "tool2"] }, true],
		[{ target, field: "name", before: "API", after: "Shop API" }, true],
		[{ target, field: "depth", before: null, after: 2 }, false],
		[{ target, field: "depth", before: 3, after: 4 }, true],
	];
	for (const name of TEAM_SWITCHES) {
		examples.push([{ target, field: `withoutAsking.${name}`, before: false, after: true }, true]);
		examples.push([{ target, field: `withoutAsking.${name}`, before: true, after: false }, false]);
	}
	for (const [change, widens] of examples) {
		const supplied = { ...change, widens: !widens, arguments: { private: true } };
		assert.deepEqual(planChange(supplied), { ...change, widens }, change.field);
	}
	assert.throws(() => Reflect.apply(planChange, undefined, [{ target, field: "withoutAsking.guessed", before: false, after: true }]),
		{ message: "This plan is no longer available." });
});

test("pausing and removal do not widen, but resuming and restoring do", () => {
	assert.equal(compare({ field: "paused", before: false, after: true }).widens, false);
	assert.equal(compare({ field: "paused", before: true, after: false }).widens, true);
	assert.equal(compare({ field: "removedAt", before: null, after: 123 }).widens, false);
	assert.equal(compare({ field: "removedAt", before: 123, after: null }).widens, true);
});

test("mixed shares keep losses and count a new reader as widening", () => {
	const before = [{ path: "api.md", readers: ["t-old", "t-stays"] }];
	const after = [{ path: "api.md", readers: ["t-stays", "t-new"], credentials: "not a field" }];
	assert.deepEqual(compare({ field: "sharedFiles", before, after }), {
		target, field: "sharedFiles", before, after: [{ path: "api.md", readers: ["t-stays", "t-new"] }], widens: true,
	});
	assert.equal(compare({ field: "sharedFiles", before, after: [{ path: "api.md", readers: ["t-stays"] }] }).widens, false);
});

test("shared-file comparisons copy nested reader arrays on both sides", () => {
	const before = [{ path: "api.md", readers: ["t-old"] }];
	const after = [{ path: "api.md", readers: ["t-new"] }];
	const change = compare({ field: "sharedFiles", before, after });
	before[0].readers.push("t-unrelated");
	after[0].readers.length = 0;
	assert.deepEqual(change.before, [{ path: "api.md", readers: ["t-old"] }]);
	assert.deepEqual(change.after, [{ path: "api.md", readers: ["t-new"] }]);
});

const authority: MoveAuthority = {
	switches: { startAgents: false, fileWork: false, closeWork: false, makeAgents: false, addRules: false, merge: false, release: false, passLimits: false, answerQuestions: false },
	folder: "/src", list: "pi2:p-shop", read: ["pi2:t-away"], file: [], note: [], ownerActions: [],
};

test("a move uses exact authority gains, while keeping losses and omitting non-wire data", () => {
	const lost = { ...authority, read: [] };
	assert.equal(compare({ field: "move", before: authority, after: lost }).widens, false);
	const gained = { ...lost, ownerActions: ["pi2:t-api"] };
	const given = { ...gained, switches: { ...gained.switches, toolArguments: true }, command: "not a field" };
	assert.deepEqual(compare({ field: "move", before: authority, after: given }), { target, field: "move", before: authority, after: gained, widens: true });
	for (const change of [{ folder: "/other" }, { list: "pi2:t-other" }, { read: ["pi2:t-new"] }, { file: ["pi2:t-new"] }, { note: ["pi2:t-new"] }, { switches: { ...authority.switches, merge: true } }]) {
		assert.equal(compare({ field: "move", before: authority, after: { ...authority, ...change } }).widens, true);
	}
});

test("release, adoption and ended hand-offs are only consequences, with exact wire values", () => {
	const ref = { list: "gh:org/repo", number: 2, token: "not a field" };
	const release = { id: "r1", teamId: target, ref, state: "pending" as const, claimant: "not a field" };
	assert.deepEqual(compare({ field: "release", before: null, after: release }), {
		target, field: "release", before: null, after: { id: "r1", teamId: target, ref: { list: ref.list, number: 2 }, state: "pending" }, widens: false,
	});
	const adoption = { sourceProject: "p-api", destinationProject: "p-shop", kind: "schedule", id: "s1", from: "a1", to: "a2", held: true } as const;
	const retained = { ...adoption, arguments: "not a field" };
	assert.deepEqual(compare({ field: "adoption", before: null, after: retained }), { target, field: "adoption", before: null, after: adoption, widens: false });
	assert.deepEqual(compare({ field: "endedHandoff", before: null, after: "h1" }), { target, field: "endedHandoff", before: null, after: "h1", widens: false });
});

test("structured comparisons select their wire keys before classing", () => {
	const repository = { owner: "org", name: "repo" };
	const worktree = { ...repository, privatePath: "/hidden" };
	const schedule = { every: "day" as const, command: "not a field" };
	const member = { agentId: "a1", teamId: target, variables: ["not a field"] };
	assert.deepEqual(compare({ field: "list", before: repository, after: worktree }), { target, field: "list", before: repository, after: repository, widens: false });
	assert.deepEqual(compare({ field: "startsFresh", before: null, after: schedule }), { target, field: "startsFresh", before: null, after: { every: "day" }, widens: true });
	assert.deepEqual(compare({ field: "members", before: null, after: [member] }), { target, field: "members", before: null, after: [{ agentId: "a1", teamId: target }], widens: true });
});

const row: TeamPlanRow = {
	plan: "plan1", revision: 2, action: "set", projectId: "p-shop", target, expiresAt: 3600000, ready: true,
	changes: [compare({ field: "wakeAbove", before: true, after: false }), compare({ field: "folder", before: null, after: "/hidden" }), compare({ field: "list", before: "above", after: "own" })],
	items: [{ key: "folder", need: "n1", state: "allowed" }, { key: "list", need: "n2", state: "allowed" }],
};
const allVisible = { change: () => true, item: () => true };

test("a hidden comparison or item is absent, and either alone makes the plan partial", () => {
	assert.deepEqual(projectTeamPlan(row, { ...allVisible, change: ({ after }) => after !== "/hidden" }),
		{ ...row, changes: [row.changes[0], row.changes[2]], ready: false, partHidden: true });
	assert.deepEqual(projectTeamPlan(row, { ...allVisible, item: ({ need }) => need !== "n1" }),
		{ ...row, items: [row.items[1]], ready: false, partHidden: true });
	assert.deepEqual(projectTeamPlan({ ...row, partHidden: true }, allVisible), { ...row, ready: false, partHidden: true });
	assert.deepEqual(projectTeamPlan(row, allVisible), row);
	assert.deepEqual(projectTeamPlan({ ...row, ready: false }, allVisible), { ...row, ready: false });
});

test("projection retains marks and order, not store metadata, and doesn't edit the source", () => {
	const source = {
		...row, binding: "private digest",
		items: row.items.map((item) => ({ ...item, receipt: "private receipt" })),
		changes: row.changes.map((change) => {
			assert(change.field === "wakeAbove" || change.field === "folder" || change.field === "list");
			return { ...change, widens: !change.widens, spec: "private spec" };
		}),
	};
	const snapshot = structuredClone(source);
	assert.deepEqual(projectTeamPlan(source, allVisible), { ...row, changes: row.changes.map((change) => ({ ...change, widens: !change.widens })) });
	assert.deepEqual(source, snapshot);
});

test("projection strips extras inside structured values and repairs wrong consequence marks", () => {
	const member = { agentId: "a1", teamId: target };
	const share = { path: "api.md", readers: ["t-web"] };
	const ref = { list: "gh:org/repo", number: 2 };
	const release = { id: "r1", teamId: target, ref, state: "pending" };
	const adoption = { sourceProject: "p-api", destinationProject: "p-shop", kind: "agent", id: "a1", from: "p-api", to: "p-shop" };
	const source = { ...row, changes: [
		{ target, field: "members", before: null, after: [{ ...member, variables: ["not a field"] }], widens: true },
		{ target, field: "sharedFiles", before: null, after: [{ ...share, root: "/not-sent" }], widens: true },
		{ target, field: "release", before: null, after: { ...release, ref: { ...ref, token: "not a field" } }, widens: true },
		{ target, field: "adoption", before: null, after: { ...adoption, held: true, arguments: "not a field" }, widens: true },
		{ target, field: "endedHandoff", before: null, after: "h1", widens: true },
	] };
	assert.deepEqual(Reflect.apply(projectTeamPlan, undefined, [source, allVisible]), { ...row, changes: [
		{ target, field: "members", before: null, after: [member], widens: true },
		{ target, field: "sharedFiles", before: null, after: [share], widens: true },
		{ target, field: "release", before: null, after: release, widens: false },
		{ target, field: "adoption", before: null, after: adoption, widens: false },
		{ target, field: "endedHandoff", before: null, after: "h1", widens: false },
	] });
});
