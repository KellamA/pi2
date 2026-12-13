// Only the fixture installs the work kind and card handler. It never starts a runner or an engine process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { checkAnswer, claim, GONE, Needs, needs, registeredNeedItems, withdrawNeed, type NeedDeviceProof, type NeedsDoc } from "../src/needs.ts";
import { Agents, Inbox, Library } from "../src/state.ts";
import { deviceSeesIn, Teams } from "../src/teams.ts";
import { askWakeupIn, defineWakeKind, deleteWakeupIn, disallowWakeups, saveWakeupIn, shownOf, wakeKind, Wakeups, type WakeDraft, type WakeUp } from "../src/wakeups.ts";
import { putWorkWakeCardIn, registerWorkWakeCardsForFixture } from "../src/workeventcards.ts";
import type { WorkWakeSpec } from "../src/workeventdelta.ts";
import { bindLocalWorkSiteIn } from "../src/workeventlocal.ts";
import { makeWorkWakeKind } from "../src/workevents.ts";
import { lead, otherLead, projectId, projectIn, scope, team, teamIn, top, withWakeStore } from "./wakefixtures.ts";

const gitSpec: WorkWakeSpec = { list: "gh:example/project", events: ["labelAdded", "itemOpened", "pullOpened"] };
const localSpec: WorkWakeSpec = { list: `pi2:${team}`, events: ["itemOpened"] };
const settings: WakeDraft = { ...scope, title: "  Poll the work list  ", words: "  Compare the new work.\n👀\n", kind: "work",
	spec: gitSpec, every: 13, tell: "fired", on: true };
const answer = { kind: "workWake", revision: 1, allow: true } as const;
const deny = { ...answer, allow: false };
const gone = { message: GONE };
const changed = { message: "This work-list wake-up no longer fits its team or list: save it again." };
const wakeIn = async (tx: Tx, id: string) => (await tx.doc(Wakeups)).items[id]!;
const teamRowIn = async (tx: Tx) => (await tx.doc(Teams)).projects[projectId]!.teams[team]!;

assert.equal(wakeKind("work"), undefined, "importing does not install the work kind");
assert.throws(() => checkAnswer(answer), /Unknown kind of answer/);
registerWorkWakeCardsForFixture();
let owner = "owner";
let duringBind: ((tx: Tx) => Promise<void>) | undefined;
const kind = makeWorkWakeKind({
	async bindIn(tx, { list }, target) {
		if (list === localSpec.list) {
			const site = await bindLocalWorkSiteIn(tx, target, list);
			if (site) return { digest: site.owner, handle: site };
			throw new Error("List no longer available");
		}
		if (list !== gitSpec.list || target.projectId !== projectId || target.team !== team || target.lead !== lead)
			throw new Error("List not in the fixture's scope");
		await duringBind?.(tx);
		return { digest: `${owner}:${list}`, handle: undefined };
	},
	async read() { return assert.fail("cards must not read a snapshot of the list"); },
});
defineWakeKind("work", { ...kind, putCardIn: putWorkWakeCardIn });

function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
	return withWakeStore(async (store) => {
		owner = "owner";
		duringBind = undefined;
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
	const askIn = async (tx: Tx, edits: Partial<WakeDraft> = {}) => {
		const { wakeup } = await pendingIn(tx, edits);
		const receipt = await cardIn(tx, wakeup);
		assert.equal(await askWakeupIn(tx, wakeup.id, receipt, receipt.revision), true);
		return receipt;
	};
	const ask = (edits?: Partial<WakeDraft>) => commit((tx) => askIn(tx, edits));
	const row = async (id: string) => (await read().snapshot(Wakeups, context))?.items[id];
	const waiting = async () => (await read().snapshot(Needs, context) as NeedsDoc | undefined)?.registeredItems ?? {};
	// Start only the Needs fixture, for its stored-card projection and claim path.
	const projectCards = async () => {
		const library = (await read().snapshot(Library, context))!, { agents } = (await read().snapshot(Agents, context))!;
		const host = { inbox: new Inbox() } as Host;
		const engine = { harness: read, context: () => context, library: () => library, agents: () => agents,
			broadcast() {}, log() {} } as unknown as Engine;
		await needs(host, engine).start!();
		return registeredNeedItems();
	};
	return { ids, commit, restart, target, author, pendingIn, cardIn, ask, row, waiting, projectCards };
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
		data: { card, shown: shownOf(wake), binding: wake.lastBinding, target: f.ids.current, proposer: f.author.proposer, generation: null } });
	assert.deepEqual(receipt, { id: stored.id, projectId, team, wakeupId: wake.id, lead, revision: wake.revision, shown: shownOf(wake), binding: wake.lastBinding });
	assert.deepEqual(await f.projectCards(), [{ ...card, id: receipt.id, projectId, conversationId: f.ids.current,
		rootConversationId: f.ids.current, title: "Lead conversation title", rootTitle: "Lead conversation title",
		agentId: top, agentName: "Draft author", blocking: false, createdAt, kind: "workWake" }]);
	assert.deepEqual(checkAnswer(answer), answer);
	assert.throws(() => checkAnswer({ ...answer, extra: gitSpec }), /not in the right form/);
	await assert.rejects(claim(receipt.id, answer), gone);
	assert.deepEqual((await f.waiting())[receipt.id], stored);
	assert.deepEqual(await f.row(wake.id), wake);
	assert.deepEqual({ on: wake.on, allowed: wake.allowed, asking: wake.asking, nextRunAt: wake.nextRunAt },
		{ on: false, allowed: null, asking: null, nextRunAt: null });

	// Even an erroneously attached receipt from an off draft cannot authorize the row.
	await f.commit(async (tx) => {
		(await wakeIn(tx, wake.id)).on = true;
		assert.equal(await askWakeupIn(tx, wake.id, receipt, receipt.revision), true);
	});
	await assert.rejects(claim(receipt.id, answer), gone);
	assert.equal((await f.row(wake.id))?.allowed, null);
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
	const first = await f.ask();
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

test("Allow takes exactly the current saved card; Deny only turns its own wake off", () => fixture(async (f) => {
	const first = await f.ask(), second = await f.ask({ spec: localSpec });
	const before = (await f.row(first.wakeupId))!, toDeny = (await f.row(second.wakeupId))!;
	await f.restart();
	await f.projectCards();
	for (const decision of [answer, deny]) await assert.rejects(claim(first.id, { ...decision, revision: 2 }), gone);
	assert.deepEqual(await f.row(first.wakeupId), before);
	assert.deepEqual(Object.keys(await f.waiting()), [first.id, second.id]);

	const outcomes = await Promise.allSettled([claim(first.id, answer), claim(first.id, answer)]);
	assert.equal(outcomes.filter(({ status }) => status === "fulfilled").length, 1);
	for (const result of outcomes) {
		if (result.status === "fulfilled") assert.deepEqual(result.value, {});
		else assert.equal(result.reason.message, GONE);
	}
	assert.deepEqual(await f.row(second.wakeupId), toDeny);
	// Deny still works if list reach was lost; it needs only the exact waiting link.
	await f.commit(async (tx) => { (await teamRowIn(tx)).list = "above"; });
	assert.deepEqual(await claim(second.id, deny), {});
	await f.restart();
	const allowed = (await f.row(first.wakeupId))!;
	assert.deepEqual(allowed, { ...before, asking: null, updatedAt: allowed.updatedAt,
		allowed: { at: allowed.updatedAt, need: first.id, revision: first.revision, shown: first.shown, binding: first.binding },
		nextRunAt: allowed.updatedAt + before.every * 60_000 });
	assert.ok(allowed.updatedAt >= before.updatedAt);
	const denied = (await f.row(second.wakeupId))!;
	assert.deepEqual(denied, { ...toDeny, on: false, asking: null, updatedAt: denied.updatedAt,
		revision: toDeny.revision + 1, generation: toDeny.generation + 1 });
	assert.deepEqual(await f.waiting(), {});
}));

test("cross-card answers and a leftover superseded card cannot touch a replacement", () => fixture(async (f) => {
	const first = await f.ask(), second = await f.ask();
	assert.equal(first.binding, second.binding);
	assert.equal(first.shown, second.shown);
	await f.commit(async (tx) => {
		const stored = (await tx.doc(Needs) as NeedsDoc).registeredItems?.[first.id];
		assert.ok(stored?.kind === "workWake");
		stored.data.card.wakeupId = second.wakeupId;
	});
	const rows = () => Promise.all([f.row(first.wakeupId), f.row(second.wakeupId)]);
	const untouched = await rows();
	await f.projectCards();
	for (const decision of [answer, deny]) await assert.rejects(claim(first.id, decision), gone);
	assert.deepEqual(await rows(), untouched);

	await f.commit(async (tx) => {
		const stored = (await tx.doc(Needs) as NeedsDoc).registeredItems?.[first.id];
		assert.ok(stored?.kind === "workWake");
		stored.data.card.wakeupId = first.wakeupId;
	});
	// Leave the old need in SQLite on purpose, as if a caller missed withdrawal.
	const replacement = await f.ask({ id: first.wakeupId, spec: localSpec });
	const replaced = await rows(), waiting = await f.waiting();
	await f.projectCards();
	for (const decision of [answer, deny]) await assert.rejects(claim(first.id, decision), gone);
	assert.deepEqual(await rows(), replaced);
	assert.deepEqual(await f.waiting(), waiting);
	assert.deepEqual(await claim(replacement.id, { ...answer, revision: replacement.revision }), {});
	assert.equal((await f.row(replacement.wakeupId))?.allowed?.need, replacement.id);
	assert.deepEqual(await f.row(second.wakeupId), untouched[1]);
}));

test("Allow refuses removed, paused, replaced-lead and earlier-conversation targets", () => fixture(async (f) => {
	const receipt = await f.ask();
	const before = await f.row(receipt.wakeupId), waiting = await f.waiting();
	await f.projectCards();
	const refuse = async () => {
		await assert.rejects(claim(receipt.id, answer), changed);
		assert.deepEqual(await f.row(receipt.wakeupId), before);
		assert.deepEqual(await f.waiting(), waiting);
	};
	await f.commit(async (tx) => { (await teamRowIn(tx)).removedAt = 1; });
	await refuse();
	await f.commit(async (tx) => {
		const row = await teamRowIn(tx);
		delete row.removedAt;
		row.paused = { at: 1, by: "person" };
	});
	await refuse();
	await f.commit(async (tx) => {
		const row = await teamRowIn(tx);
		delete row.paused;
		row.conversation = f.ids.earlier;
		row.earlier = [f.ids.current];
	});
	await refuse();
	await f.commit(async (tx) => {
		const { teams, members } = (await tx.doc(Teams)).projects[projectId]!;
		Object.assign(teams[team]!, { lead: otherLead, conversation: f.ids.other, earlier: [] });
		members[otherLead] = team;
	});
	await refuse();
	await f.commit(async (tx) => {
		const { teams, members } = (await tx.doc(Teams)).projects[projectId]!;
		Object.assign(teams[team]!, { lead, conversation: f.ids.current, earlier: [f.ids.earlier] });
		delete members[otherLead];
		// Pause/Resume can leave the row on, with the same revision but a cancelled generation.
		await disallowWakeups(tx, team, "Paused", { cancelOnly: true });
	});
	await assert.rejects(claim(receipt.id, answer), gone);
	assert.deepEqual(await f.row(receipt.wakeupId), { ...before, generation: before!.generation + 1 });
	assert.deepEqual(await f.waiting(), waiting);
	// A deleted wake-up must never be recreated by its leftover card.
	assert.deepEqual(await f.commit((tx) => deleteWakeupIn(tx, scope, receipt.wakeupId, receipt.revision)), { asking: receipt.id });
	await assert.rejects(claim(receipt.id, answer), gone);
	assert.equal(await f.row(receipt.wakeupId), undefined);
}));

test("Allow refuses displayed fields, binding identity and real list reach drifting independently", () => fixture(async (f) => {
	const git = await f.ask(), local = await f.ask({ spec: localSpec });
	const storedIn = async (tx: Tx) => {
		const stored = (await tx.doc(Needs) as NeedsDoc).registeredItems?.[git.id];
		assert.ok(stored?.kind === "workWake");
		return stored.data;
	};
	const before = await f.row(git.wakeupId), localBefore = await f.row(local.wakeupId);
	for (const edit of [
		async (tx: Tx) => { (await storedIn(tx)).card.words = "Other words"; },
		async (tx: Tx) => { (await storedIn(tx)).card.spec.events.reverse(); },
		async (tx: Tx) => { (await storedIn(tx)).card.spec.list = localSpec.list; },
		async (tx: Tx) => { (await storedIn(tx)).proposer!.agentName = "Different author"; },
	]) {
		const original = (await f.waiting())[git.id]!;
		await f.commit(edit);
		const waiting = await f.waiting();
		await f.projectCards();
		await assert.rejects(claim(git.id, answer), changed);
		assert.deepEqual(await f.waiting(), waiting);
		assert.deepEqual(await f.row(git.wakeupId), before);
		await f.commit(async (tx) => { (await tx.doc(Needs) as NeedsDoc).registeredItems![git.id] = original; });
	}
	owner = "new-owner-same-list-id";
	await f.projectCards();
	await assert.rejects(claim(git.id, answer), changed);
	await f.commit(async (tx) => { (await teamRowIn(tx)).list = "above"; });
	await assert.rejects(claim(local.id, answer), changed);
	assert.deepEqual(await f.row(git.wakeupId), before);
	assert.deepEqual(await f.row(local.wakeupId), localBefore);
	assert.deepEqual(Object.keys(await f.waiting()), [git.id, local.id]);
}));

test("claim rolls back the taken card and any writes made during a failed final proof", () => fixture(async (f) => {
	const receipt = await f.ask();
	const before = await f.row(receipt.wakeupId), waiting = await f.waiting();
	for (const edit of [
		async (tx: Tx) => { (await wakeIn(tx, receipt.wakeupId)).words = "Changed after entering the binding read"; },
		async (tx: Tx) => { (await teamRowIn(tx)).paused = { at: 1, by: "person" }; },
	]) {
		await f.projectCards();
		let tookCard = false, stagedEdit = false;
		duringBind = async (tx) => {
			tookCard = (await tx.doc(Needs) as NeedsDoc).registeredItems?.[receipt.id] === undefined;
			await edit(tx);
			stagedEdit = true;
		};
		await assert.rejects(claim(receipt.id, answer), changed);
		assert.ok(tookCard && stagedEdit, "the claim staged both mutations before refusing");
		await f.restart();
		assert.deepEqual(await f.row(receipt.wakeupId), before);
		assert.deepEqual(await f.waiting(), waiting);
	}
	duringBind = undefined;
	await f.projectCards();
	assert.deepEqual(await claim(receipt.id, answer), {}); // The paused mutation rolled back as well.
}));

test("a hidden card is gone to a device, and even a visible card grants no device answer path", () => fixture(async (f) => {
	const receipt = await f.ask();
	const waiting = await f.waiting(), before = await f.row(receipt.wakeupId);
	let seen = 0;
	const device: NeedDeviceProof = {
		device: "fixture-device",
		async standingIn() { return undefined; },
		async seesIn(tx, stored) {
			assert.deepEqual(stored, waiting[receipt.id]);
			seen++;
			return deviceSeesIn(tx, { team });
		},
	};
	await f.projectCards();
	await f.commit(async (tx) => { (await tx.doc(Teams)).preview!.on = false; });
	assert.equal(await f.commit((tx) => deviceSeesIn(tx, { team })), false);
	for (const decision of [answer, deny]) await assert.rejects(claim(receipt.id, decision, device), gone);
	await f.commit(async (tx) => { (await tx.doc(Teams)).preview!.on = true; });
	assert.equal(await f.commit((tx) => deviceSeesIn(tx, { team })), true);
	for (const decision of [answer, deny]) await assert.rejects(claim(receipt.id, decision, device), gone);
	assert.equal(seen, 4);
	assert.deepEqual(await f.row(receipt.wakeupId), before);
	assert.deepEqual(await f.waiting(), waiting);
}));
