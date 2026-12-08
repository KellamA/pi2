import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { folderNow } from "../src/teams.ts";
import { allowWakeup, askWakeupIn, defineWakeKind, deleteWakeupIn, shownOf, type WakeCard, type WakeUp, Wakeups, saveWakeupIn } from "../src/wakeups.ts";
import { lead, projectIn, scope, teamIn, withWakeStore } from "./wakefixtures.ts";

const draft = { ...scope, title: "Look", words: "Take a look", kind: "test-check", spec: { a: 1, b: 2 }, every: 5, tell: "fired", on: true } as const;
defineWakeKind(draft.kind, {
	isCheck: true, carriesOutsideText: true, check: async () => {},
	binding: async (tx, _spec, target) => ({ digest: (await folderNow(target.team, tx)) ?? "none" }),
});
const card = (wake: WakeUp, id: string): WakeCard => ({ ...scope, id, wakeupId: wake.id, lead, revision: wake.revision, shown: shownOf(wake), binding: wake.lastBinding });

await withWakeStore(async ({ commit, read, restart, preview }) => {
	const ids = await commit(projectIn);
	await preview();
	const stored = () => read().snapshot(Wakeups, BACKGROUND_CONTEXT);
	await assert.rejects(commit((tx) => saveWakeupIn(tx, draft)), /Unknown team/);
	assert.equal(await stored(), undefined, "never-teamed project wrote a wake-ups document");
	console.log("ok  a never-teamed project does not create pi2.wakeups, even with preview on");
	await commit((tx) => teamIn(tx, ids));
	await assert.rejects(commit((tx) => saveWakeupIn(tx, { ...draft, kind: "unregistered" })), /cannot make this kind/);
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
	assert.equal(await allow({ ...b, id: a.id }), false, "stale card must not approve the current revision");
	assert.equal(await allow({ ...b, revision: a.revision }), false, "stale revision must not approve the current card");
	assert.equal(await allow({ ...b, shown: a.shown }), false, "stale displayed content must not approve the current card");
	await commit((tx) => teamIn(tx, ids, { folder: "/wake-test-moved" }));
	assert.equal(await allow(b), false, "stale binding must not approve the current card");
	assert.equal((await stored())?.items[first.id]?.allowed, null);
	await commit((tx) => teamIn(tx, ids));
	assert.equal(await allow(b), true);
	assert.equal(await allow(b), false, "a card can be used only once");
	const same = await commit((tx) => saveWakeupIn(tx, { ...draft, id: first.id, words: edited.words, spec: { b: 2, a: 1 } }));
	assert.equal(same.wakeup.revision, edited.revision);
	assert.equal(same.wakeup.allowed?.need, b.id);
	const off = await commit((tx) => saveWakeupIn(tx, { ...draft, id: first.id, words: edited.words, on: false }));
	assert.equal(off.wakeup.allowed, null);
	assert.equal(off.wakeup.lastBinding, b.binding);
	const on = await commit((tx) => saveWakeupIn(tx, { ...draft, id: first.id, words: edited.words }));
	assert.equal(on.wakeup.allowed, null);
	assert.equal(on.wakeup.revision, off.wakeup.revision + 1);
	assert.equal(await commit((tx) => deleteWakeupIn(tx, scope, first.id, off.wakeup.revision)), undefined);
	assert.deepEqual(await commit((tx) => deleteWakeupIn(tx, scope, first.id, on.wakeup.revision)), { asking: null });
	await restart();
	assert.equal((await stored())?.items[first.id], undefined);
	const { wakeup: next } = await commit((tx) => saveWakeupIn(tx, draft));
	assert.equal(next.id, "u2", "a deleted id must not be reused after reopening the store");
	console.log("ok  wake-up persistence, never-reused ids, exact card/revision/binding, and no-op approval");
});
