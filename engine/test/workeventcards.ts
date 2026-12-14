// Only the fixture installs the work kind and card handler. It never starts a runner or an engine process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { checkAnswer, claim, GONE, Needs, needs, registeredNeedItems, teamsNeedsYouTool, withdrawNeed, type NeedDeviceProof, type NeedsDoc } from "../src/needs.ts";
import { Projects, projects } from "../src/projects.ts";
import { Agents, Inbox, Library } from "../src/state.ts";
import { deviceSeesIn, putTeam, Teams } from "../src/teams.ts";
import { checkTeamCallerIn, type TeamCaller, type TeamWriteSite } from "../src/teamtool.ts";
import { askWakeupIn, defineWakeKind, deleteWakeupIn, disallowWakeups, saveWakeupIn, shownOf, wakeKind, wakeSiteIn, Wakeups, type WakeDraft, type WakeUp } from "../src/wakeups.ts";
import { putWorkWakeCardIn, registerWorkWakeCardsForFixture, workWakeProposalRules } from "../src/workeventcards.ts";
import type { WorkWakeSpec } from "../src/workeventdelta.ts";
import { bindLocalWorkSiteIn } from "../src/workeventlocal.ts";
import { makeWorkWakeKind } from "../src/workevents.ts";
import { lead, otherLead, otherTeam, otherTeamFixture, projectId, projectIn, scope, team, teamIn, top, withWakeStore } from "./wakefixtures.ts";

const gitSpec: WorkWakeSpec = { list: "gh:example/project", events: ["labelAdded", "itemOpened", "pullOpened"] };
const localSpec: WorkWakeSpec = { list: `pi2:${team}`, events: ["itemOpened"] };
const input = { title: "  Poll the work list  ", words: "  Compare the new work.\n👀\n", kind: "work",
	spec: gitSpec, every: 13, tell: "fired", on: true } as const;
const settings: WakeDraft = { ...scope, ...input };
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
		if (list.startsWith("pi2:")) {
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
	const wakes = () => read().snapshot(Wakeups, context);
	const row = async (id: string) => (await wakes())?.items[id];
	const waiting = async () => (await read().snapshot(Needs, context) as NeedsDoc | undefined)?.registeredItems ?? {};
	// Use isolated feature state for projection, claim, and (when requested) the proposer-facing tool.
	const projectCards = async (forTool = false) => {
		const library = (await read().snapshot(Library, context))!, { agents } = (await read().snapshot(Agents, context))!;
		const host = { inbox: new Inbox(), conversations: () => library.conversations } as Host;
		const engine = { harness: read, context: () => context, library: () => library, agents: () => agents,
			broadcast() {}, log() {} } as unknown as Engine;
		if (forTool) await projects(host, engine).start!();
		await needs(host, engine).start!();
		return registeredNeedItems();
	};
	const caller = { ...scope, agentId: lead, watcher: false };
	const propose = (callId: string, to = team, edits: Record<string, unknown> = {}, from: TeamCaller = caller, conversationId = ids.current) => {
		const proposal = { kind: "wakeup", teamId: to, wakeup: { ...input, ...edits } };
		return workWakeProposalRules.run(from, { action: "propose", proposal }, { api: read(), context, conversationId, callId } as unknown as TeamWriteSite);
	};
	return { ids, commit, restart, target, author, pendingIn, cardIn, ask, wakes, row, waiting, projectCards, caller, propose };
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

const topCaller: TeamCaller = { projectId, team: projectId, agentId: top, watcher: false };
const proposalId = ({ text }: { text: string }) => /^Proposed wake-up: see card (n\d+)\.$/u.exec(text)![1]!;

test("an own-team proposal persists only its exact attributed card; pending replay does not install it", () => fixture(async (f) => {
	const agentName = "Own-team author";
	await f.commit(async (tx) => { (await tx.doc(Agents)).agents[lead]!.name = agentName; });
	const { text } = await f.propose("own-call");
	const id = proposalId({ text });
	await f.restart();
	const waiting = await f.waiting(), stored = waiting[id];
	assert.ok(stored?.kind === "workWake");
	const { data, createdAt } = stored;
	const wake = { ...input, ...scope, on: false };
	const card = { revision: 1, teamId: team, lead, wakeupId: "u1", wakeupTitle: input.title,
		words: input.words, every: input.every, tell: "fired", spec: gitSpec };
	const proposer = { team, agentId: lead, agentName, conversationId: f.ids.current };
	const binding = await f.commit(async (tx) => (await kind.binding(tx, gitSpec, f.target)).digest);
	assert.deepEqual(stored, { id, projectId, conversationId: f.ids.current, callId: "own-call", createdAt, kind: "workWake",
		data: { card, target: f.ids.current, shown: shownOf(wake), binding, generation: null, proposer,
			draft: { wake, from: f.caller, callId: "own-call", wakeupId: card.wakeupId } } });
	assert.deepEqual(await f.projectCards(true), [{ ...card, id, projectId, conversationId: f.ids.current,
		rootConversationId: f.ids.current, title: "Lead conversation title", rootTitle: "Lead conversation title",
		agentId: lead, agentName, blocking: false, createdAt, kind: "workWake" }]);
	assert.deepEqual(await f.wakes(), { items: {}, next: 2 });
	assert.deepEqual(await f.propose("own-call"), { text });
	await assert.rejects(f.propose("own-call", team, {}, topCaller, f.ids.root), changed);
	await assert.rejects(f.propose("own-call", team, { spec: { ...gitSpec, events: [...gitSpec.events].reverse() } }), changed);
	owner = "new-owner";
	await assert.rejects(f.propose("own-call"), changed);
	owner = "owner";
	for (const decision of [answer, deny]) await assert.rejects(claim(id, { ...decision, revision: 2 }), gone);
	const receipt = { id, ...scope, wakeupId: card.wakeupId, lead, revision: card.revision, shown: data.shown, binding };
	assert.equal(await f.commit((tx) => askWakeupIn(tx, card.wakeupId, receipt, card.revision)), false);
	const tool = teamsNeedsYouTool(), api = { conversationId: f.ids.current } as never;
	const list = await tool.execute({ action: "list" }, api, context);
	assert.ok(!list.isError && !JSON.stringify(list).includes(id));
	assert.ok((await tool.execute({ action: "withdraw", id }, api, context)).isError);
	assert.deepEqual(await f.waiting(), waiting);
	const saved = await f.commit((tx) => saveWakeupIn(tx, { ...settings, spec: localSpec }));
	assert.equal(saved.wakeup.id, "u2");
	assert.equal(await f.row(card.wakeupId), undefined);
}));

test("only own or immediately lower live teams can be proposed to, never the top", () => fixture(async (f) => {
	const provision = (above: string) => f.commit((tx) => putTeam(tx, { ...otherTeamFixture(f.ids), above }));
	const otherList = { ...localSpec, list: `pi2:${otherTeam}` };
	await provision(team);
	for (const call of [
		() => f.propose("top", projectId),
		() => f.propose("top-self", projectId, {}, topCaller, f.ids.root),
		() => f.propose("grandchild", otherTeam, { spec: otherList }, topCaller, f.ids.root),
		() => f.propose("up", team, { spec: localSpec }, { ...f.caller, team: otherTeam, agentId: otherLead }, f.ids.other),
		() => f.propose("earlier", team, {}, f.caller, f.ids.earlier),
		() => f.propose("wrong-caller", team, {}, topCaller),
		() => f.propose("wrong-project", team, {}, { ...f.caller, projectId: "different-project" }),
	]) await assert.rejects(call(), changed);
	const childId = proposalId(await f.propose("child", otherTeam, { spec: otherList }));
	const child = (await f.waiting())[childId];
	assert.equal(child?.kind, "workWake");
	assert.equal(child.conversationId, f.ids.other);
	assert.equal(child.data.card.lead, otherLead);
	assert.deepEqual(child.data.proposer, { team, agentId: lead, agentName: lead, conversationId: f.ids.current });
	const direct = proposalId(await f.propose("direct", team, { spec: localSpec }, topCaller, f.ids.root));
	assert.deepEqual(Object.keys(await f.waiting()), [childId, direct]);
	await provision(projectId);
	await assert.rejects(f.propose("sibling", otherTeam, { spec: otherList }), changed);
	await assert.rejects(f.propose("child", otherTeam, { spec: otherList }), changed);
	assert.deepEqual(await f.wakes(), { items: {}, next: 3 });
}));

test("proposal rechecks full proposer and target standing after binding; refusal rolls back the commit", () => fixture(async (f) => {
	await f.commit((tx) => putTeam(tx, otherTeamFixture(f.ids)));
	const edits = [
		async (tx: Tx) => { (await tx.doc(Library)).conversations[f.ids.root]!.access = "read"; },
		async (tx: Tx) => { (await tx.doc(Agents)).agents[top]!.removedAt = 1; },
		async (tx: Tx) => { (await tx.doc(Projects)).projects[projectId]!.conversation = f.ids.earlier; },
		async (tx: Tx) => { (await tx.doc(Teams)).preview!.on = false; },
		async (tx: Tx) => { (await teamRowIn(tx)).paused = { at: 1, by: "person" }; },
		async (tx: Tx) => { (await teamRowIn(tx)).removedAt = 1; },
		async (tx: Tx) => { (await teamRowIn(tx)).above = otherTeam; },
		async (tx: Tx) => { Object.assign(await teamRowIn(tx), { conversation: f.ids.earlier, earlier: [f.ids.current] }); },
	];
	for (const edit of edits) {
		let reached = false;
		duringBind = async (tx) => { reached = true; await edit(tx); };
		await assert.rejects(f.propose("drift", team, {}, topCaller, f.ids.root), changed);
		assert.ok(reached, "the refusal followed a successful pre-bind standing check");
		assert.deepEqual(await f.waiting(), {});
		assert.equal(await f.wakes(), undefined, "refusal did not even reserve an id");
	}
	duringBind = undefined;
	assert.deepEqual(await f.propose("drift", team, {}, topCaller, f.ids.root), { text: "Proposed wake-up: see card n1." });
}));

test("proposal refuses invalid specs, unreadable lists and collisions without replacing a live row", () => fixture(async (f) => {
	const { wakeup: live } = await f.commit((tx) => saveWakeupIn(tx, { ...settings, spec: localSpec }));
	const before = await f.wakes();
	for (const edits of [
		{ id: live.id }, { projectId }, { team }, { asking: "n1" }, { kind: "command" },
		{ tell: "found" }, { on: "true" }, { title: "" }, { words: "x".repeat(20_001) }, { every: 1.5 },
		{ spec: { ...localSpec, extra: true } }, { spec: { ...localSpec, events: ["itemOpened", "itemOpened"] } },
	]) await assert.rejects(f.propose("invalid", team, edits), changed);
	await assert.rejects(f.propose("wrong-list", team, { spec: { ...gitSpec, list: "gh:example/other" } }), /Choose a readable work list/);
	await assert.rejects(f.propose("wrong-event", team, { spec: { ...localSpec, events: ["labelAdded"] } }), /only on GitHub lists/);
	await f.commit(async (tx) => { (await teamRowIn(tx)).list = "above"; });
	await assert.rejects(f.propose("lost-reach", team, { spec: localSpec }), /Choose a readable work list/);
	assert.deepEqual(await f.wakes(), before);
	await f.commit(async (tx) => { (await tx.doc(Wakeups)).next = 1; });
	await assert.rejects(f.propose("collision"), changed);
	assert.deepEqual(await f.wakes(), { items: { [live.id]: live }, next: 1 });
	assert.deepEqual(await f.waiting(), {});
}));

const proposalIn = async (tx: Tx, id: string) => {
	const need = (await tx.doc(Needs) as NeedsDoc).registeredItems?.[id];
	assert.ok(need?.kind === "workWake" && need.data.draft);
	return need;
};

test("Allow consumes exactly one proposal and installs only its approved row; Deny and call replay do not schedule", () => fixture(async (f) => {
	const first = proposalId(await f.propose("allow-call", team, { on: false }, topCaller, f.ids.root));
	const second = proposalId(await f.propose("deny-call", team, { spec: localSpec }));
	await f.restart();
	const waiting = await f.waiting(), stored = waiting[first];
	assert.ok(stored?.kind === "workWake" && stored.data.draft && stored.data.proposer);
	const { card, draft, binding, shown, proposer } = stored.data;
	assert.deepEqual(await f.wakes(), { items: {}, next: 3 }, "no row or timer before Allow, whatever the input's on value");
	await f.projectCards();
	const outcomes = await Promise.allSettled([claim(first, answer), claim(first, answer)]);
	const succeeded = outcomes.filter(({ status }) => status === "fulfilled");
	assert.deepEqual(succeeded, [{ status: "fulfilled", value: {} }]);
	for (const outcome of outcomes) if (outcome.status === "rejected") assert.equal(outcome.reason.message, GONE);
	await f.restart();
	const installed = (await f.row(card.wakeupId))!;
	assert.ok(installed);
	const at = installed.updatedAt;
	const approved = { items: { [card.wakeupId]: { ...draft.wake, id: card.wakeupId, on: true, generation: 1, revision: card.revision,
		lastBinding: binding, asking: null, allowed: { at, need: first, revision: card.revision, shown, binding },
		nextRunAt: at + input.every * 60_000, lastRun: null, failures: 0, found: [], pending: [],
		createdAt: at, updatedAt: at, createdBy: { kind: "proposal", need: first, proposer } } }, next: 3 };
	assert.deepEqual(await f.wakes(), approved);
	assert.deepEqual(await f.waiting(), { [second]: waiting[second] });
	await f.projectCards();
	await f.commit(async (tx) => { (await teamRowIn(tx)).list = "above"; });
	assert.deepEqual(await claim(second, deny), {}, "Deny needs neither the old scope nor a readable list");
	await f.restart();
	assert.deepEqual(await f.wakes(), approved);
	assert.deepEqual(await f.waiting(), {});

	// putNeed deduplicates only while a card waits. The replay can reserve another inert draft, not act on the old decision.
	await f.commit(async (tx) => { (await teamRowIn(tx)).list = "own"; });
	assert.notEqual(proposalId(await f.propose("allow-call", team, { on: false }, topCaller, f.ids.root)), first);
	assert.notEqual(proposalId(await f.propose("deny-call", team, { spec: localSpec })), second);
	await f.projectCards();
	for (const id of [first, second]) await assert.rejects(claim(id, answer), gone);
	assert.deepEqual(await f.wakes(), { ...approved, next: 5 });
}));

test("proposal Allow refuses stale proposer standing, direct scope, current lead and list reach", () => fixture(async (f) => {
	await f.commit((tx) => putTeam(tx, otherTeamFixture(f.ids)));
	const id = proposalId(await f.propose("scope", team, { spec: localSpec }, topCaller, f.ids.root));
	const waiting = await f.waiting(), before = await f.wakes();
	for (const [edit, restore] of [
		[async (tx: Tx) => { (await tx.doc(Library)).conversations[f.ids.root]!.access = "read"; },
			async (tx: Tx) => { (await tx.doc(Library)).conversations[f.ids.root]!.access = "ask"; }],
		[async (tx: Tx) => { (await tx.doc(Agents)).agents[top]!.name = "Renamed proposer"; },
			async (tx: Tx) => { (await tx.doc(Agents)).agents[top]!.name = top; }],
		[async (tx: Tx) => { (await teamRowIn(tx)).above = otherTeam; },
			async (tx: Tx) => { (await teamRowIn(tx)).above = projectId; }],
		[async (tx: Tx) => { Object.assign(await teamRowIn(tx), { conversation: f.ids.earlier, earlier: [f.ids.current] }); },
			async (tx: Tx) => { Object.assign(await teamRowIn(tx), { conversation: f.ids.current, earlier: [f.ids.earlier] }); }],
		[async (tx: Tx) => { (await teamRowIn(tx)).list = "above"; },
			async (tx: Tx) => { (await teamRowIn(tx)).list = "own"; }],
	] as const) {
		await f.commit(edit);
		await f.projectCards();
		await assert.rejects(claim(id, answer), changed);
		await f.restart();
		assert.deepEqual(await f.waiting(), waiting);
		assert.deepEqual(await f.wakes(), before);
		await f.commit(restore);
	}
	await f.projectCards();
	assert.deepEqual(await claim(id, answer), {});
}));

test("proposal Allow refuses a valid replacement lead without consuming the card; Deny still works", () => fixture(async (f) => {
	const { wakeup: unrelated } = await f.commit((tx) => f.pendingIn(tx, { spec: localSpec, title: "Unrelated wake-up" }));
	assert.equal(unrelated.allowed, null);
	const id = proposalId(await f.propose("replaced-lead", team, { spec: localSpec }, topCaller, f.ids.root));
	const waiting = await f.waiting(), stored = waiting[id], before = await f.wakes();
	assert.ok(stored?.kind === "workWake");
	assert.equal(stored.data.card.lead, lead);
	assert.equal(stored.conversationId, f.ids.current);
	assert.deepEqual(before, { items: { [unrelated.id]: unrelated }, next: 3 });

	// Replace only the target lead. The top can still propose to this direct child, and its own list is still readable.
	const replacement = { ...scope, lead: otherLead, conversationId: f.ids.other };
	await f.commit(async (tx) => {
		await teamIn(tx, f.ids, { lead: otherLead, conversation: f.ids.other, earlier: [f.ids.earlier, f.ids.current] });
		assert.deepEqual(await checkTeamCallerIn(tx, f.ids.root, "propose"), topCaller);
		assert.deepEqual(await wakeSiteIn(tx, scope), replacement);
		assert.equal((await bindLocalWorkSiteIn(tx, replacement, localSpec.list))?.owner, team);
	});
	await f.projectCards();
	await assert.rejects(claim(id, answer), changed);
	await f.restart();
	assert.deepEqual(await f.waiting(), waiting);
	assert.deepEqual(await f.wakes(), before);

	await f.projectCards();
	assert.deepEqual(await claim(id, deny), {});
	assert.deepEqual(await f.waiting(), {});
	assert.deepEqual(await f.wakes(), before);
}));

test("proposal Allow rolls back after a final proof fails and never overwrites a reserved-id collision", () => fixture(async (f) => {
	const { wakeup: unrelated } = await f.commit((tx) => saveWakeupIn(tx, { ...settings, spec: localSpec }));
	const id = proposalId(await f.propose("collision", team, {}, topCaller, f.ids.root));
	const before = (await f.wakes())!, waiting = await f.waiting(), stored = waiting[id];
	assert.ok(stored?.kind === "workWake");
	const reserved = stored.data.card.wakeupId;
	const collision = { ...unrelated, id: reserved };
	for (const [edit, refusal] of [
		[async (tx: Tx) => { (await tx.doc(Agents)).agents[top]!.removedAt = 1; }, changed],
		[async (tx: Tx) => { (await teamRowIn(tx)).paused = { at: 1, by: "person" }; }, changed],
		[async (tx: Tx) => { (await tx.doc(Wakeups)).items[reserved] = collision; }, gone],
	] as const) {
		let staged = false;
		duringBind = async (tx) => {
			assert.equal((await tx.doc(Needs) as NeedsDoc).registeredItems?.[id], undefined, "claim already took the card");
			assert.equal((await tx.doc(Wakeups)).items[reserved], undefined, "binding sees no provisional row");
			await edit(tx);
			staged = true;
		};
		await f.projectCards();
		await assert.rejects(claim(id, answer), refusal);
		assert.ok(staged);
		await f.restart();
		assert.deepEqual(await f.waiting(), waiting);
		assert.deepEqual(await f.wakes(), before);
	}
	duringBind = undefined;
	owner = "different-repository-identity";
	await f.projectCards();
	await assert.rejects(claim(id, answer), changed);
	owner = "owner";
	await f.commit(async (tx) => { (await tx.doc(Wakeups)).items[reserved] = collision; });
	await assert.rejects(claim(id, answer), gone);
	await f.restart();
	assert.deepEqual(await f.waiting(), waiting);
	assert.deepEqual(await f.wakes(), { ...before, items: { ...before.items, [reserved]: collision } });
	await f.commit(async (tx) => { delete (await tx.doc(Wakeups)).items[reserved]; });
	await f.projectCards();
	assert.deepEqual(await claim(id, answer), {}, "the proposer removal and target pause did not commit either");
	assert.deepEqual(await f.row(unrelated.id), unrelated);
}));

test("proposal claim refuses mismatched display, reserved ids, cross-card drafts and device answers", () => fixture(async (f) => {
	const first = proposalId(await f.propose("first")), second = proposalId(await f.propose("second"));
	const before = await f.wakes(), original = (await f.waiting())[first];
	assert.ok(original?.kind === "workWake");
	for (const [edit, refusal] of [
		[(data: typeof original.data) => { data.card.words = data.card.words.trim(); }, changed],
		[(data: typeof original.data) => { data.card.spec.events.reverse(); }, changed],
		[(data: typeof original.data) => { data.draft!.wake.spec.events.reverse(); }, changed],
		[(data: typeof original.data) => { Object.assign(data.draft!.wake, { on: true }); }, changed],
		[(data: typeof original.data) => { data.proposer!.agentName = "Other author"; }, changed],
		[(data: typeof original.data) => { data.card.lead = otherLead; }, changed],
		[(data: typeof original.data) => { data.card.wakeupId = "u2"; }, gone],
	] as const) {
		await f.commit(async (tx) => { edit((await proposalIn(tx, first)).data); });
		await f.projectCards();
		await assert.rejects(claim(first, answer), refusal);
		await f.commit(async (tx) => { (await proposalIn(tx, first)).data = original.data; });
	}
	const secondCard = (await f.waiting())[second];
	assert.ok(secondCard?.kind === "workWake");
	await f.commit(async (tx) => { (await proposalIn(tx, first)).data = secondCard.data; });
	await f.projectCards();
	for (const decision of [answer, deny]) await assert.rejects(claim(first, decision), gone);
	await f.commit(async (tx) => { (await proposalIn(tx, first)).data = original.data; });
	await f.projectCards();
	const device: NeedDeviceProof = { device: "fixture-device", async standingIn() { return undefined; }, seesIn: (tx) => deviceSeesIn(tx, { team }) };
	assert.ok(await f.commit((tx) => deviceSeesIn(tx, { team })));
	for (const decision of [answer, deny]) await assert.rejects(claim(first, decision, device), gone);
	await f.restart();
	assert.deepEqual(await f.wakes(), before);
	assert.deepEqual(await f.waiting(), { [first]: original, [second]: secondCard });
}));
