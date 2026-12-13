// Only the fixture installs the work kind and card definition. It never starts a runner or an engine process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { checkAnswer, claim, defineNeedKind, GONE, Needs, needs, registeredNeedItems, withdrawNeed, type NeedsDoc } from "../src/needs.ts";
import { Agents, Inbox, Library } from "../src/state.ts";
import { askWakeupIn, defineWakeKind, saveWakeupIn, shownOf, wakeKind, Wakeups, type WakeDraft, type WakeUp } from "../src/wakeups.ts";
import { putWorkWakeCardIn, workWakeCardKind } from "../src/workeventcards.ts";
import type { WorkWakeSpec } from "../src/workeventdelta.ts";
import { makeWorkWakeKind } from "../src/workevents.ts";
import { lead, projectId, projectIn, scope, team, teamIn, top, withWakeStore } from "./wakefixtures.ts";

const gitSpec: WorkWakeSpec = { list: "gh:example/project", events: ["labelAdded", "itemOpened", "pullOpened"] };
const localSpec: WorkWakeSpec = { list: `pi2:${team}`, events: ["itemOpened"] };
const settings: WakeDraft = { ...scope, title: "  Poll the work list  ", words: "  Compare the new work.\n👀\n", kind: "work",
	spec: gitSpec, every: 13, tell: "fired", on: true };
const answer = { kind: "workWake", revision: 1, allow: true } as const;
const changed = { message: "This work-list wake-up no longer fits its team or list: save it again." };

assert.equal(wakeKind("work"), undefined, "importing does not install the work kind");
assert.throws(() => checkAnswer(answer), /Unknown kind of answer/);
defineNeedKind("workWake", workWakeCardKind);
let owner = "owner";
const kind = makeWorkWakeKind({
	async bindIn(_tx, { list }, target) {
		assert.equal(target.projectId, projectId);
		assert.equal(target.team, team);
		assert.equal(target.lead, lead);
		if (list !== gitSpec.list && list !== localSpec.list) throw new Error("List not in the fixture's scope");
		return { digest: `${owner}:${list}`, handle: undefined };
	},
	async read() { return assert.fail("card construction must not read a snapshot of the list"); },
});
defineWakeKind("work", { ...kind, putCardIn: putWorkWakeCardIn });

function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
	return withWakeStore(async (store) => {
		owner = "owner";
		await run(await setup(store));
	});
}
async function setup({ commit, read, preview, restart }: Parameters<Parameters<typeof withWakeStore>[0]>[0]) {
	const ids = await commit(projectIn);
	await commit(async (tx) => {
		await teamIn(tx, ids);
		(await tx.doc(Library)).conversations[ids.current]!.title = "Lead conversation title";
	});
	await preview();
	const target = { ...scope, lead, conversationId: ids.current };
	const author = { kind: "proposal", need: "fixture-origin", proposer: { team: projectId, agentId: top, agentName: "Draft author", conversationId: ids.root } } as const;
	const pendingIn = (tx: Tx, edits: Partial<WakeDraft> = {}) => saveWakeupIn(tx, { ...settings, ...edits }, author);
	const cardIn = (tx: Tx, wake: WakeUp) => wakeKind("work")!.putCardIn!(tx, wake, target);
	const row = async (id: string) => (await read().snapshot(Wakeups, context))?.items[id];
	const waiting = async () => (await read().snapshot(Needs, context) as NeedsDoc | undefined)?.registeredItems ?? {};
	// Start only the Needs fixture, when a test needs its internal projection or to show a claim cannot act.
	const projectCards = async () => {
		const library = (await read().snapshot(Library, context))!, { agents } = (await read().snapshot(Agents, context))!;
		const host = { inbox: new Inbox() } as Host;
		const engine = { harness: read, context: () => context, library: () => library, agents: () => agents,
			broadcast() {}, log() {} } as unknown as Engine;
		await needs(host, engine).start!();
		return registeredNeedItems();
	};
	return { ids, commit, restart, target, author, pendingIn, cardIn, row, waiting, projectCards };
}

test("a person's full save needs no card; a saved draft and its card cannot enable the wake", () => fixture(async (f) => {
	const person = (await f.commit((tx) => saveWakeupIn(tx, { ...settings, spec: localSpec }))).wakeup;
	assert.deepEqual(person.allowed, { at: person.updatedAt, need: null, shown: shownOf(person), revision: person.revision, binding: person.lastBinding });
	assert.equal(person.asking, null);
	assert.ok(person.nextRunAt !== null);
	await assert.rejects(f.commit((tx) => f.cardIn(tx, person)), changed);
	assert.deepEqual(await f.waiting(), {});

	const { wake, receipt } = await f.commit(async (tx) => {
		const { wakeup: wake } = await f.pendingIn(tx, { on: false });
		const receipt = await f.cardIn(tx, wake);
		assert.equal(await askWakeupIn(tx, wake.id, receipt, receipt.revision), false, "off draft cannot be attached as a live ask");
		return { wake, receipt };
	});
	await f.restart();
	const stored = (await f.waiting())[receipt.id];
	assert.ok(stored?.kind === "workWake");
	const { createdAt } = stored;
	const card = { revision: wake.revision, teamId: team, lead, wakeupId: wake.id, wakeupTitle: settings.title,
		words: settings.words, every: settings.every, tell: "fired", spec: gitSpec };
	assert.deepEqual(stored, { id: receipt.id, projectId, conversationId: f.ids.current, callId: null, createdAt, kind: "workWake",
		data: { card, shown: shownOf(wake), binding: wake.lastBinding, target: f.ids.current, proposer: f.author.proposer } });
	assert.deepEqual(receipt, { id: stored.id, projectId, team, wakeupId: wake.id, lead, revision: wake.revision, shown: shownOf(wake), binding: wake.lastBinding });
	assert.deepEqual(await f.projectCards(), [{ ...card, id: receipt.id, projectId, conversationId: f.ids.current,
		rootConversationId: f.ids.current, title: "Lead conversation title", rootTitle: "Lead conversation title",
		agentId: top, agentName: "Draft author", blocking: false, createdAt, kind: "workWake" }]);
	assert.deepEqual(checkAnswer(answer), answer);
	assert.throws(() => checkAnswer({ ...answer, extra: gitSpec }), /not in the right form/);
	await assert.rejects(claim(receipt.id, answer), /cannot act on an answer to a work-list wake-up yet/);
	assert.deepEqual((await f.waiting())[receipt.id], stored);
	assert.deepEqual(await f.row(wake.id), wake);
	assert.deepEqual({ on: wake.on, allowed: wake.allowed, asking: wake.asking, nextRunAt: wake.nextRunAt },
		{ on: false, allowed: null, asking: null, nextRunAt: null });
}));

test("refuses stale or unsaved rows, changed binding and the wrong lead, conversation or list", () => fixture(async (f) => {
	const { wakeup: wake } = await f.commit((tx) => f.pendingIn(tx));
	const changeSpecOrder = { ...gitSpec, events: [...gitSpec.events].reverse() };
	for (const change of [
		{ id: "unsaved" }, { revision: wake.revision + 1 }, { words: wake.words.trim() }, { on: false },
		{ tell: "found" }, { spec: changeSpecOrder }, { spec: localSpec }, { lastBinding: "old" }, { createdBy: { kind: "person" } },
	] satisfies Partial<WakeUp>[]) await assert.rejects(f.commit((tx) => f.cardIn(tx, { ...wake, ...change })), changed);
	for (const change of [{ projectId: "another-project" }, { team: "another-team" }, { lead: top }, { conversationId: f.ids.earlier }]) {
		await assert.rejects(f.commit((tx) => putWorkWakeCardIn(tx, wake, { ...f.target, ...change })), changed);
	}
	await assert.rejects(f.commit((tx) => f.pendingIn(tx, { tell: "found" })), /must use tell: fired/);
	owner = "different-owner";
	await assert.rejects(f.commit((tx) => f.cardIn(tx, wake)), changed);
	assert.deepEqual(await f.waiting(), {});
	assert.deepEqual(await f.row(wake.id), wake);
}));

test("a superseding save withdraws the old card atomically; neither receipt approves anything", () => fixture(async (f) => {
	const first = await f.commit(async (tx) => {
		const { wakeup } = await f.pendingIn(tx);
		const receipt = await f.cardIn(tx, wakeup);
		assert(await askWakeupIn(tx, wakeup.id, receipt, receipt.revision));
		return receipt;
	});
	const before = await f.row(first.wakeupId);
	assert.ok(before);
	assert.deepEqual({ asking: before.asking, allowed: before.allowed, nextRunAt: before.nextRunAt },
		{ asking: first.id, allowed: null, nextRunAt: null });
	const replace = (fail: boolean) => f.commit(async (tx) => {
		const { wakeup, withdrawn } = await f.pendingIn(tx, { id: first.wakeupId, spec: localSpec });
		assert.equal(withdrawn, first.id);
		assert.equal((await withdrawNeed(tx, withdrawn!))?.kind, "workWake");
		const receipt = await f.cardIn(tx, fail ? { ...wakeup, revision: first.revision } : wakeup);
		assert.equal(await askWakeupIn(tx, wakeup.id, first, first.revision), false);
		assert(await askWakeupIn(tx, wakeup.id, receipt, receipt.revision));
		return receipt;
	});
	await assert.rejects(replace(true), changed);
	assert.deepEqual(await f.row(first.wakeupId), before);
	assert.deepEqual(Object.keys(await f.waiting()), [first.id]);
	const second = await replace(false);
	assert.notEqual(second.id, first.id);
	assert.notEqual(second.binding, first.binding);
	assert.equal(second.revision, first.revision + 1);
	await f.restart();
	const cards = await f.projectCards();
	assert.deepEqual(cards.map(({ id }) => id), [second.id]);
	assert.equal(cards[0]?.kind, "workWake");
	assert.deepEqual(cards[0]?.spec, localSpec);
	await assert.rejects(claim(first.id, answer), { message: GONE });
	const row = await f.row(first.wakeupId);
	assert.ok(row);
	assert.deepEqual({ asking: row.asking, allowed: row.allowed, nextRunAt: row.nextRunAt },
		{ asking: second.id, allowed: null, nextRunAt: null });
}));
