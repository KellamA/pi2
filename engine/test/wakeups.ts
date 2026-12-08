import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { folderNow, putTeam } from "../src/teams.ts";
import { allowWakeup, askWakeupIn, defineWakeKind, deleteWakeupIn, shownOf, type WakeCard, type WakeDraft, type WakeUp, Wakeups, saveWakeupIn } from "../src/wakeups.ts";
import { lead, otherLead, otherScope, otherTeamFixture, projectId, projectIn, scope, teamIn, withWakeStore } from "./wakefixtures.ts";

const draft = { ...scope, title: "Look", words: "Take a look", kind: "test-check", spec: { a: 1, b: 2 }, every: 5, tell: "fired", on: true } as const;
const checkKind: Parameters<typeof defineWakeKind>[1] = {
	isCheck: true, carriesOutsideText: true,
	check: async (_tx, spec) => { if (spec.a !== 1) throw new Error("Bad test spec"); },
	binding: async (tx, _spec, target) => ({ digest: (await folderNow(target.team, tx)) ?? "none", handle: null }),
	run: async () => { throw new Error("the store must not start a run"); },
};
defineWakeKind(draft.kind, checkKind);
defineWakeKind("test-work", { ...checkKind, isCheck: false, carriesOutsideText: false });
const card = (wake: WakeUp, id: string): WakeCard => ({ ...scope, id, wakeupId: wake.id, lead, revision: wake.revision, shown: shownOf(wake), binding: wake.lastBinding });

await withWakeStore(async ({ commit, read, restart, preview }) => {
	const ids = await commit(projectIn);
	await preview();
	const stored = () => read().snapshot(Wakeups, BACKGROUND_CONTEXT);
	await assert.rejects(commit((tx) => saveWakeupIn(tx, draft)), /Unknown team/);
	assert.equal(await stored(), undefined, "never-teamed project wrote a wake-ups document");
	const absent: WakeCard = { ...scope, id: "absent", wakeupId: "u1", lead, revision: 1, shown: shownOf(draft), binding: "none" };
	for (const [name, change, expected] of [
		["ask", () => commit((tx) => askWakeupIn(tx, "u1", absent, 1)), false],
		["allow", () => commit((tx) => allowWakeup(tx, "u1", absent, 1)), false],
		["delete", () => commit((tx) => deleteWakeupIn(tx, scope, "u1", 1)), undefined],
	] as const) {
		assert.equal(await change(), expected, name);
		assert.equal(await stored(), undefined, `committed refusal of ${name} wrote pi2.wakeups`);
	}
	console.log("ok  a never-teamed project does not create pi2.wakeups, even with preview on");
	await commit(async (tx) => { await teamIn(tx, ids); await putTeam(tx, otherTeamFixture(ids)); });
	const invalid: [string, Partial<WakeDraft>, RegExp][] = [
		["no top-team wake-up", { team: projectId }, /Wake-ups are for leads/],
		["empty title", { title: "" }, /title must be 1 to 200/],
		["words too long", { words: "x".repeat(20_001) }, /must be 1 to 20,000/],
		["fractional interval", { every: 1.2 }, /must be a whole number/],
		["unknown tell mode", { tell: "other" as WakeDraft["tell"] }, /tell must be fired or found/],
		["found unsupported", { tell: "found" }, /cannot yet tell a lead/],
		["unregistered kind", { kind: "unregistered" }, /cannot make this kind/],
		["invalid spec", { spec: { a: 2 } }, /Bad test spec/],
	];
	for (const [name, change, expected] of invalid) await assert.rejects(commit((tx) => saveWakeupIn(tx, { ...draft, ...change })), expected, name);
	const { wakeup: first } = await commit((tx) => saveWakeupIn(tx, draft));
	assert.equal(first.allowed, null);
	const a = card(first, "card-a");
	assert.equal(await commit((tx) => askWakeupIn(tx, first.id, a, a.revision)), true);
	await restart();
	assert.deepEqual((await stored())?.items[first.id], { ...first, asking: a.id }, "stored wake-up and waiting card survived restart");
	const { wakeup: edited, withdrawn } = await commit((tx) => saveWakeupIn(tx, { ...draft, id: first.id, words: "New words" }));
	assert.equal(withdrawn, a.id);
	const b = card(edited, "card-b");
	assert.equal(await commit((tx) => askWakeupIn(tx, edited.id, b, b.revision)), true);
	const allow = (need: WakeCard, revision = need.revision) => commit((tx) => allowWakeup(tx, first.id, need, revision));
	const ask = (need: WakeCard) => commit((tx) => askWakeupIn(tx, first.id, need, need.revision));
	for (const [name, attempt] of [
		["stale card must not approve the current revision", () => allow({ ...b, id: a.id })],
		["wake-up revision alone must match", () => allow({ ...b, revision: a.revision })],
		["card revision alone must match", () => allow({ ...b, revision: a.revision }, b.revision)],
		["wrong wake-up id", () => allow({ ...b, wakeupId: "u99" })],
		["wrong lead", () => allow({ ...b, lead: otherLead })],
		["wrong valid scope", () => allow({ ...b, ...otherScope, lead: otherLead })],
		["stale displayed content", () => allow({ ...b, shown: a.shown })],
		["cannot attach a second card to a row already asking", () => ask(b)],
	] as const) assert.equal(await attempt(), false, name);
	await commit((tx) => teamIn(tx, ids, { folder: "/wake-test-moved" }));
	for (const [name, need] of [
		["stale binding must not approve the current card", b],
		["live digest alone must not substitute for the saved binding", { ...b, binding: "/wake-test-moved" }],
	] as const) assert.equal(await allow(need), false, name);
	assert.equal((await stored())?.items[first.id]?.allowed, null);
	await commit((tx) => teamIn(tx, ids));
	assert.equal(await allow(b), true);
	assert.equal((await stored())?.items[first.id]?.asking, null, "Allow clears asking");
	for (const [name, attempt] of [
		["a card can be used only once", () => allow(b)],
		["cannot attach to a row already allowed", () => ask(b)],
	] as const) assert.equal(await attempt(), false, name);
	const same = await commit((tx) => saveWakeupIn(tx, { ...draft, id: first.id, words: edited.words, spec: { b: 2, a: 1 } }));
	assert.equal(same.wakeup.revision, edited.revision);
	assert.equal(same.wakeup.allowed?.need, b.id);
	await commit((tx) => teamIn(tx, ids, { folder: "/wake-test-moved" }));
	const off = await commit((tx) => saveWakeupIn(tx, { ...draft, id: first.id, words: edited.words, on: false }));
	assert.equal(off.wakeup.allowed, null);
	assert.equal(off.wakeup.lastBinding, b.binding, "turning off retains the prior digest, not the drifted one");
	await commit((tx) => teamIn(tx, ids));
	assert.equal(await ask(card(off.wakeup, "card-off")), false, "cannot attach a card to a row that is off");
	const on = await commit((tx) => saveWakeupIn(tx, { ...draft, id: first.id, words: edited.words }));
	assert.equal(on.wakeup.allowed, null);
	assert.equal(on.wakeup.revision, off.wakeup.revision + 1);
	assert.equal(await ask(card(on.wakeup, "card-delete")), true);
	for (const [name, site, revision, expected] of [
		["wrong revision", scope, off.wakeup.revision, undefined],
		["another valid team's scope", otherScope, on.wakeup.revision, undefined],
		["delete returns the waiting card", scope, on.wakeup.revision, { asking: "card-delete" }],
	] as const) assert.deepEqual(await commit((tx) => deleteWakeupIn(tx, site, first.id, revision)), expected, name);
	await restart();
	assert.equal((await stored())?.items[first.id], undefined);
	const { wakeup: next } = await commit((tx) => saveWakeupIn(tx, draft));
	assert.equal(next.id, "u2", "a deleted id must not be reused after reopening the store");

	const work = { ...draft, kind: "test-work" };
	const proposal = { kind: "proposal", need: "proposal" } as const;
	const approvalCases: [string, Partial<WakeDraft>, boolean, boolean, boolean?][] = [
		["personal non-check is allowed at creation", {}, false, true],
		["proposed non-check needs a card", {}, true, false, true],
		["person edits the non-check", { words: "Edited" }, false, true],
		["person turns the non-check off", { on: false }, false, false],
		["person turns the non-check on again", { on: true }, false, true],
	];
	let editing: WakeDraft = work;
	for (const [name, change, proposed, allowed, startEditing] of approvalCases) {
		const { wakeup } = await commit((tx) => saveWakeupIn(tx, { ...editing, ...change }, proposed ? proposal : undefined));
		assert.equal(wakeup.allowed !== null, allowed, name);
		if (allowed) assert.equal(wakeup.allowed?.need, null, name);
		if (startEditing || editing.id !== undefined) editing = wakeup;
	}
	await commit(async (tx) => { (await tx.doc(Wakeups)).next = Number.MAX_SAFE_INTEGER + 1; });
	await assert.rejects(commit((tx) => saveWakeupIn(tx, draft)), /ids are exhausted/);
	console.log("ok  wake-up persistence, never-reused ids, exact card/revision/binding, and no-op approval");
});
