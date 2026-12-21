// No engine process, commands or Keychain: isolated SQLite and in-memory variable objects.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import { commandCheckProposalRules, commandWakeKind, prepareCommandCardVariables, registerCommandCheckCards, registerCommandWakeKind } from "../src/checks.ts";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { claim, claimAsLead, GONE, needs, needsIn, registeredNeedItems, teamsNeedsYouTool, withdrawNeed } from "../src/needs.ts";
import { projects } from "../src/projects.ts";
import { Agents, Inbox, Library } from "../src/state.ts";
import { putTeam, Teams, wireWakeupTeam, type TeamsEvent } from "../src/teams.ts";
import type { TeamWriteSite } from "../src/teamtool.ts";
import { prepareVariableValues, VariableValues, variableRevisionsNow, variables, variablesAccount } from "../src/variables.ts";
import { wakeUpRowFor, wakeViewsIn, type WakeUpRow } from "../src/wakeuprows.ts";
import { runWakeupNow, saveWakeup, turnOffWakeup, type WakeupSettings } from "../src/wakeuprequests.ts";
import { createWakeRunner, finishRunIn } from "../src/wakeupruns.ts";
import { askWakeupIn, defineWakeKind, deleteWakeupIn, disallowWakeups, saveWakeupIn, wakeKind, wakeSiteIn, Wakeups, type WakeCard, type WakeUp } from "../src/wakeups.ts";
import { arriveIn, Wakes } from "../src/wakes.ts";
import { until } from "./patience.ts";
import { lead, otherLead, otherTeam, otherTeamFixture, projectId, projectIn, scope, team, teamIn, top, withWakeStore } from "./wakefixtures.ts";

const changed = { message: "This check no longer fits its folder or variables: edit it, then allow it again." };
const input = { title: "Poll", words: "Read the result", every: 3, tell: "fired", kind: "command", on: true,
	spec: { command: "  printf stand-in\n", variables: ["UNSET", "SET"], when: "changed" } } as const;
const spec = { ...input.spec, variables: [...input.spec.variables] };
const value = "variable-value-not-on-card";
const OWNER = /^variables\/owner\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const viewRows = (view: TeamsEvent | undefined) => view?.projects[projectId]?.wakeups as WakeUpRow[] | undefined;
assert.equal(wakeKind("command"), undefined);
registerCommandWakeKind();
registerCommandCheckCards();
wireWakeupTeam((id, tx) => tx?.doc(Wakeups).then(({ items }) => items[id]?.team));

function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
	return withWakeStore(async (store) => {
		const folder = realpathSync(mkdtempSync(join(tmpdir(), "pi2-checkcards-")));
		try { await run(await setup(store, folder)); }
		finally { rmSync(folder, { recursive: true, force: true }); }
	});
}
async function setup({ read, commit, preview, restart }: Parameters<Parameters<typeof withWakeStore>[0]>[0], folder: string) {
	const ids = await commit(projectIn);
	const alias = join(folder, "effective");
	symlinkSync(folder, alias);
	await preview();
	await commit(async (tx) => {
		await teamIn(tx, ids, { folder: alias });
		await putTeam(tx, { ...otherTeamFixture(ids), above: team });
		// Neither has a value yet: only the feature's own handler, below, gives SET one, in an item of the lead's own.
		(await tx.doc(Agents)).agents[lead]!.variables = [{ name: "SET", set: false }, { name: "UNSET", set: false }];
	});
	const refresh = async () => (await read().snapshot(Agents, context))!.agents;
	const library = (await read().snapshot(Library, context))!;
	// The profiles as the engine holds them, read again after each change the variables feature stores (its incarnation too).
	let agents = await refresh();
	const host = { inbox: new Inbox(), conversations: () => library.conversations, features: [] } as unknown as Host;
	const events: unknown[] = [];
	const engine = { harness: read, context: () => context, library: () => library, agents: () => agents,
		broadcast(event: unknown) { events.push(event); }, log(...line: unknown[]) { events.push(line); } } as unknown as Engine;
	// Synthetic stand-in items by account: no Keychain.
	const items = new Map<string, Record<string, unknown>>();
	let onRead: (() => Promise<void>) | undefined;
	const values = new VariableValues({ async read(key) {
		const hook = onRead; onRead = undefined;
		await hook?.();
		return structuredClone(items.get(key));
	}, async write(key, item) { items.set(key, structuredClone(item) as Record<string, unknown>); },
	async delete(key) { items.delete(key); }, exclusive: async (_, change) => change() });
	const variablesFeature = variables(host, engine, values);
	await variablesFeature.start!();
	await prepareVariableValues(lead, []); // Drain startup's reconciliation on the lead's own gate.
	const setValue = async (next: string) => {
		await variablesFeature.handlers!["variables.set"]!({ agentId: lead, name: "SET", value: next }, undefined as never);
		agents = await refresh();
	};
	await setValue(value);
	assert.deepEqual(agents[lead]?.variables, [{ name: "SET", set: true }, { name: "UNSET", set: false }]);
	const ownAccount = () => {
		const [key, ...others] = [...items.keys()];
		assert(key !== undefined && others.length === 0 && OWNER.test(key), "the value is in one item named by the lead's private identity");
		return key;
	};
	assert.deepEqual(items.get(ownAccount()), { SET: value });
	assert(!items.has(variablesAccount(lead)), "never an item named by the lead's id");
	await projects(host, engine).start!();
	const needsFeature = needs(host, engine);
	await needsFeature.start!();
	const row = async (id: string) => (await read().snapshot(Wakeups, context))?.items[id];
	const wire = async (id: string) => {
		assert(await commit(async (tx) => Object.hasOwn((await needsIn(tx)).registeredItems ?? {}, id)), "card must be stored");
		return until("command card projected", () => registeredNeedItems().find((card) => card.id === id), { patience: 10_000 });
	};
	const save = (names: string[] = [], id?: string) => commit(async (tx) => {
		const { wakeup, withdrawn } = await saveWakeupIn(tx, { ...scope, ...input, id, spec: { ...spec, variables: names } });
		if (withdrawn) await withdrawNeed(tx, withdrawn);
		const card = await commandWakeKind.putCardIn(tx, wakeup, { ...scope, lead, conversationId: ids.current });
		assert(await askWakeupIn(tx, wakeup.id, card, card.revision));
		return card;
	});
	const answer = (card: Pick<WakeCard, "id" | "revision">, allow = true, device?: string) =>
		claim(card.id, { kind: "commandCheck", revision: card.revision, allow }, device);
	const settings: WakeupSettings = { putCardIn: commandWakeKind.putCardIn, async changeAndCancel(fn) { return commit(fn); } };
	const person = { provePerson: () => true };
	const waiting = (id: string) => commit(async (tx) => Object.hasOwn((await needsIn(tx)).registeredItems ?? {}, id));
	// The lead's own item, replaced by one with the same value and no generation marker: its stamp no longer proves it.
	return { answer, ids, commit, row, save, wire, alias, events, waiting, replaceAccount: () => { items.set(ownAccount(), { SET: value }); },
		restart: async () => { await restart(); await needsFeature.start!(); },
		async putAway(owner: number, kind: "archive" | "delete", withdrawn: string) {
			const mark = kind === "archive" ? { archivedAt: 1 } : { deleted: true };
			await commit(async (tx) => { Object.assign((await tx.doc(Library)).conversations[owner]!, mark); });
			Object.assign(library.conversations[owner]!, mark);
			needsFeature.putAwayChanged!();
			await until("generic withdrawal", () => !registeredNeedItems().some(({ id }) => id === withdrawn), { patience: 10_000 });
			assert.equal(await waiting(withdrawn), false);
		},
		views: () => commit((tx) => wakeViewsIn(tx, Date.now(), true)),
		readAsking: (id: string) => commit(async (tx) => viewRows((await wakeViewsIn(tx, Date.now(), true))?.mac)?.find((wake) => wake.id === id)?.asking ?? null),
		async runNow(id: string) {
			const runner = createWakeRunner({ commit, snapshot: (token) => read().snapshot(token, context) }, () => {}, finishRunIn);
			try {
				return await runWakeupNow({ ...runner, commit, overBudget: () => undefined,
					holdLimitConfirmation: async () => assert.fail("an unallowed wake-up must not reach its limit"),
					nextInputModelIn: async () => assert.fail("an unallowed wake-up must not reach its model"),
				}, person, { id });
			} finally { await runner.stop(); }
		},
		reask: (id: string) => commit(async (tx) => {
			const wake = JSON.parse(JSON.stringify((await tx.doc(Wakeups)).items[id]!)) as WakeUp;
			const target = await wakeSiteIn(tx, wake, true); assert(target);
			const card = await commandWakeKind.putCardIn(tx, wake, target);
			assert(await askWakeupIn(tx, id, card, card.revision, true));
			return card;
		}),
		frameRecords: { get agents() { return agents; }, library }, beforeVariableRead: (hook: () => Promise<void>) => { onRead = hook; },
		changeValue: () => setValue("fresh stand-in value"),
		saveSettings: (wakeup: Record<string, unknown>) => saveWakeup(settings, person, { wakeup }),
		off: (id: string) => turnOffWakeup(settings, person, { id }),
		propose: (target: string, callId: string, agent = lead) => commandCheckProposalRules.run(
			{ projectId, team: agent === top ? projectId : team, agentId: agent, watcher: false },
			{ action: "propose", proposal: { kind: "wakeup", teamId: target, wakeup: { ...input, spec: { ...spec, variables: [] } } } } as never,
			{ context, api: read(), conversationId: agent === top ? ids.root : ids.current, callId } as unknown as TeamWriteSite),
	};
}

test("bound display is exact and attributed; only a person claims one receipt per check", () => fixture(async (f) => {
	await prepareCommandCardVariables(lead, spec.variables); // Legacy preparation may stamp but cannot prove the result of that repair.
	assert(await prepareCommandCardVariables(lead, spec.variables));
	const a = await f.save(spec.variables), b = await f.save();
	const wire = await f.wire(a.id);
	assert.deepEqual(wire, { id: a.id, projectId, conversationId: f.ids.current, rootConversationId: f.ids.current,
		title: lead, rootTitle: lead, agentId: lead, agentName: lead, blocking: false, createdAt: wire.createdAt,
		kind: "commandCheck", revision: a.revision, teamId: team, lead, wakeupId: a.wakeupId,
		wakeupTitle: input.title, words: input.words, every: input.every, tell: input.tell, folder: realpathSync(f.alias), spec });
	const tool = teamsNeedsYouTool(), api = { conversationId: f.ids.current } as never;
	const list = await tool.execute({ action: "list" }, api, context);
	assert(!list.isError && !JSON.stringify(list).includes(a.id));
	assert((await tool.execute({ action: "withdraw", id: a.id }, api, context)).isError);
	await assert.rejects(claimAsLead(a.id, { text: "Allow" }, { conversationId: f.ids.current } as never, async () => assert.fail("agent allowed")));
	await assert.rejects(f.answer(a, true, "not-yet-wired"), { message: GONE });
	assert.equal((await f.row(a.wakeupId))?.allowed, null);
	assert.deepEqual(await f.answer(a), {});
	assert.equal((await f.row(a.wakeupId))?.allowed?.need, a.id);
	assert.equal((await f.row(b.wakeupId))?.allowed, null);
	await assert.rejects(f.answer(a), { message: GONE });
	assert.deepEqual(await f.answer(b, false), {});
	const { on, allowed, asking, nextRunAt } = (await f.row(b.wakeupId))!;
	assert.deepEqual({ on, allowed, asking, nextRunAt }, { on: false, allowed: null, asking: null, nextRunAt: null });
	assert(!JSON.stringify(f.events).includes(value));
}));

test("off, replacement, removal, paused standing and a stale answer cannot allow", () => fixture(async (f) => {
	const a = await f.save(); await f.wire(a.id);
	await assert.rejects(f.answer({ ...a, revision: a.revision + 1 }), { message: GONE });
	await assert.rejects(claim(a.id, { kind: "commandCheck", revision: a.revision, allow: true, extra: true } as never), /not in the right form/);
	await f.commit(async (tx) => { (await tx.doc(Wakeups)).items[a.wakeupId]!.on = false; });
	await assert.rejects(f.answer(a), changed);
	const b = await f.save([], a.wakeupId); await f.wire(b.id);
	await assert.rejects(f.answer(a), { message: GONE });
	await f.commit((tx) => teamIn(tx, f.ids, { folder: f.alias, paused: { at: 1, by: "person" } }));
	assert.equal(await f.waiting(b.id), true, "Pause alone does not withdraw the card");
	await assert.rejects(f.answer(b), changed);
	assert.equal((await f.row(b.wakeupId))?.allowed, null);
	assert.equal((await f.row(b.wakeupId))?.asking, null);
	assert.equal(await f.waiting(b.id), false);
	await f.commit((tx) => teamIn(tx, f.ids, { folder: f.alias }));
	const c = await f.save(); await f.wire(c.id);
	await f.commit(async (tx) => { assert(await deleteWakeupIn(tx, scope, c.wakeupId, c.revision)); });
	await assert.rejects(f.answer(c), changed); // A leftover card cannot approve a deleted row.
	assert.equal(await f.row(c.wakeupId), undefined);
}));

for (const race of ["folder", "selected name", "revision", "standing"] as const) test(`claim refuses a late change to ${race}`, (t) => fixture(async (f) => {
	const card = await f.save(); await f.wire(card.id);
	const binding = commandWakeKind.binding;
	let compared = false;
	t.mock.method(commandWakeKind, "binding", async (tx: Tx, spec: Parameters<typeof binding>[1], target: Parameters<typeof binding>[2]) => {
		const wake = (await tx.doc(Wakeups)).items[card.wakeupId]!;
		const row = (await tx.doc(Teams)).projects[projectId]!.teams[team]!;
		const bound = await binding(tx, spec, target);
		const read = tx.doc.bind(tx);
		let libraryReads = 0;
		t.mock.method(tx, "doc", async (...args: unknown[]) => {
			const result = await Reflect.apply(read, tx, args);
			// wakeSiteIn's second Library read is teamOf's last awaited document.
			if (args[0] === Library && ++libraryReads === 2) {
				if (race === "folder") { unlinkSync(f.alias); symlinkSync(tmpdir(), f.alias); }
				if (race === "selected name") wake.spec.variables = ["SET"];
				if (race === "revision") wake.revision++;
				if (race === "standing") row.paused = { at: 1, by: "person" };
				compared = true;
			}
			return result;
		});
		return bound;
	});
	await assert.rejects(f.answer(card), changed);
	assert(compared);
	assert.equal((await f.row(card.wakeupId))?.allowed, null);
}));

test("a binding digest is not a substitute for the displayed content", () => fixture(async (f) => {
	const card = await f.save();
	await f.commit(async (tx) => {
		const need = (await needsIn(tx)).registeredItems![card.id]!;
		assert.equal(need.kind, "commandCheck");
		need.data.card.folder = "/not-the-bound-folder";
	});
	await until("changed display projected", () => registeredNeedItems().some((item) => item.kind === "commandCheck" && item.folder === "/not-the-bound-folder"), { patience: 10_000 });
	await assert.rejects(f.answer(card), changed);
	assert.equal((await f.row(card.wakeupId))?.allowed, null);
}));

test("legacy preparation can repair before a fresh card but cannot allow the old one", () => fixture(async (f) => {
	await assert.rejects(f.save(spec.variables), changed);
	await prepareCommandCardVariables(lead, spec.variables);
	assert(await prepareCommandCardVariables(lead, spec.variables));
	const card = await f.save(spec.variables); await f.wire(card.id);
	f.replaceAccount();
	await assert.rejects(f.answer(card), changed); // Allow repaired the unstamped account, not the binding.
	await assert.rejects(f.answer(card), changed); // New revisions still do not match the card.
	assert.equal((await f.row(card.wakeupId))?.allowed, null);
}));

test("proposal is attributed to its author; only the exact, currently eligible target can be installed", () => fixture(async (f) => {
	await assert.rejects(f.propose(projectId, "top"), changed);
	const { text } = await f.propose(otherTeam, "test-call");
	const id = /^Proposed wake-up: see card (n\d+)\.$/.exec(text)![1]!;
	assert.deepEqual(await f.propose(otherTeam, "test-call"), { text });
	await assert.rejects(f.propose(team, "test-call"), changed);
	const card = await f.wire(id); assert.equal(card.kind, "commandCheck");
	assert.equal(card.agentId, lead); assert.equal(card.conversationId, f.ids.current);
	assert.equal(card.teamId, otherTeam); assert.equal(card.lead, otherLead);
	assert.equal(await f.row(card.wakeupId), undefined);
	const move = (above: string) => f.commit(async (tx) => {
		await putTeam(tx, { ...otherTeamFixture(f.ids), above });
		await disallowWakeups(tx, otherTeam, "The team moved: allow this wake-up again.");
	});
	await move(projectId);
	await assert.rejects(f.propose(otherTeam, "sibling"), changed);
	await move(team);
	await assert.rejects(f.answer(card), { message: GONE });
	assert.equal(await f.waiting(id), false);
	assert.equal(await f.row(card.wakeupId), undefined);
	const denied = await f.propose(team, "deny");
	const own = await f.wire(denied.text.match(/n\d+/)![0]); assert.equal(own.kind, "commandCheck");
	assert.deepEqual(await f.answer(own, false), {});
	assert.equal(await f.row(own.wakeupId), undefined);
}));

test("lifecycle disallow withdraws saved cards and kills receipts, only in the affected team", () => fixture(async (f) => {
	const approved = await f.save(), waiting = await f.save();
	const other = await f.saveSettings({ ...input, projectId, team: otherTeam, spec: { ...spec, variables: [] } });
	await f.wire(approved.id); await f.wire(waiting.id); await f.wire(other.asking!);
	await f.answer(approved);
	const before = (await f.row(approved.wakeupId))!, why = "The team's folder moved: allow this wake-up again.";
	const keys = [approved.wakeupId, other.id].map((ref) => `wakeup:${ref}:fixture`);
	await f.commit(async (tx) => {
		for (const [i, ref] of [approved.wakeupId, other.id].entries()) {
			await arriveIn(tx, f.ids.current, { key: keys[i]!, kind: "wakeup", label: "fixture", ended: "fired", ref, text: "fixture" });
		}
	});
	const queued = () => f.commit(async (tx) => (await tx.doc(Wakes)).arrived[f.ids.current]?.map(({ key }) => key));
	await f.commit((tx) => disallowWakeups(tx, team, why, { cancelOnly: true }));
	assert.deepEqual(await queued(), keys);
	assert.deepEqual(await f.row(approved.wakeupId), { ...before, generation: before.generation + 1 });
	assert.equal(await f.waiting(waiting.id), true);
	await f.commit((tx) => disallowWakeups(tx, team, why));
	for (const card of [approved, waiting]) {
		const { on, allowed, asking, offBecause, nextRunAt } = (await f.row(card.wakeupId))!;
		assert.deepEqual({ on, allowed, asking, offBecause, nextRunAt }, { on: false, allowed: null, asking: null, offBecause: why, nextRunAt: null });
	}
	assert.equal((await f.row(approved.wakeupId))?.generation, before.generation + 2);
	assert.equal(await f.waiting(waiting.id), false);
	assert.equal(await f.waiting(other.asking!), true);
	assert.deepEqual(await queued(), [keys[1]]);
	await assert.rejects(f.answer(waiting), { message: GONE });
}));

test("a saved card does not survive a reparent with the same lead, folder and binding", () => fixture(async (f) => {
	const put = (above: string) => f.commit((tx) => putTeam(tx, { ...otherTeamFixture(f.ids), above, folder: f.alias }));
	await put(team);
	const { id, asking } = await f.saveSettings({ ...input, projectId, team: otherTeam, spec: { ...spec, variables: [] } });
	const card = await f.wire(asking!); assert.equal(card.kind, "commandCheck");
	const before = (await f.row(id))!.lastBinding;
	await put(projectId); // Deliberately omit the lifecycle hook. The card snapshot must catch this on its own.
	const bound = await f.commit((tx) => commandWakeKind.binding(tx, card.spec, { projectId, team: otherTeam, lead: otherLead, conversationId: f.ids.other }));
	assert.equal(bound.digest, before);
	await assert.rejects(f.answer(card), changed);
	assert.equal(await f.waiting(card.id), false);
	assert.equal((await f.row(id))?.allowed, null);
}));

test("a same-lead replacement conversation withdraws the original card", () => fixture(async (f) => {
	const card = await f.save(); await f.wire(card.id);
	await f.commit((tx) => teamIn(tx, f.ids, { folder: f.alias, conversation: f.ids.earlier, earlier: [f.ids.current] }));
	await assert.rejects(f.answer(card), changed);
	assert.equal(await f.waiting(card.id), false);
	assert.equal((await f.row(card.wakeupId))?.asking, null);
	assert.equal((await f.row(card.wakeupId))?.allowed, null);
}));

test("unrelated team and proposal changes do not stale a command card", () => fixture(async (f) => {
	const card = await f.save(); await f.wire(card.id);
	await f.propose(otherTeam, "unrelated");
	await f.saveSettings({ ...input, projectId, team: otherTeam, spec: { ...spec, variables: [] } });
	await f.commit((tx) => putTeam(tx, { ...otherTeamFixture(f.ids), above: team, paused: { at: 1, by: "person" } }));
	assert.deepEqual(await f.answer(card), {});
}));

test("a selected value revision changing after binding cannot be allowed", (t) => fixture(async (f) => {
	await prepareCommandCardVariables(lead, spec.variables);
	assert(await prepareCommandCardVariables(lead, spec.variables));
	const card = await f.save(spec.variables); await f.wire(card.id);
	const binding = commandWakeKind.binding;
	let old: string | undefined, writing: Promise<unknown> | undefined;
	t.mock.method(commandWakeKind, "binding", async (...args: Parameters<typeof binding>) => {
		const bound = await binding(...args);
		old = bound.handle.variableRevisions.find(({ name }) => name === "SET")?.revision;
		assert(old && variableRevisionsNow(lead, spec.variables)?.get("SET") === old);
		writing = f.changeValue(); // The private proof is held while the real variables seam writes the new value.
		assert.equal(variableRevisionsNow(lead, spec.variables), undefined);
		return bound;
	});
	try { await assert.rejects(f.answer(card), changed); }
	finally { await writing; }
	assert(old && writing);
	assert(await prepareCommandCardVariables(lead, spec.variables));
	assert.notEqual(variableRevisionsNow(lead, spec.variables)?.get("SET"), old);
	assert.equal((await f.row(card.wakeupId))?.allowed, null);
}));

test("a card changed between preparation and take is not allowed", () => fixture(async (f) => {
	await prepareCommandCardVariables(lead, spec.variables);
	assert(await prepareCommandCardVariables(lead, spec.variables));
	const card = await f.save(spec.variables); await f.wire(card.id);
	f.beforeVariableRead(() => f.commit(async (tx) => {
		(await needsIn(tx)).registeredItems![card.id]!.createdAt++; // Same revision, binding and exact check display.
	}));
	await assert.rejects(f.answer(card), changed);
	assert.equal((await f.row(card.wakeupId))?.allowed, null);
	assert.equal(await f.waiting(card.id), true);
	assert.deepEqual(await f.answer(card), {}, "a fresh reading of the unchanged check can allow");
}));

test("failure after a proposal row is staged leaves no row or receipt", (t) => fixture(async (f) => {
	const { text } = await f.propose(otherTeam, "late-failure");
	const card = await f.wire(text.match(/n\d+/)![0]); assert.equal(card.kind, "commandCheck");
	const binding = commandWakeKind.binding;
	let staged = false;
	t.mock.method(commandWakeKind, "binding", async (tx: Tx, ...args: [Parameters<typeof binding>[1], Parameters<typeof binding>[2]]) => {
		const bound = await binding(tx, ...args);
		const row = (await tx.doc(Wakeups)).items[card.wakeupId];
		assert(row?.on && row.asking === card.id && row.allowed === null);
		staged = true;
		row.title = "Not the title that was shown";
		return bound;
	});
	await assert.rejects(f.answer(card), changed);
	assert(staged);
	assert.equal(await f.row(card.wakeupId), undefined);
	assert.equal(await f.waiting(card.id), true);
}));

test("id-only turn-on asks the real command card with the exact stored selected names", () => fixture(async (f) => {
	await prepareCommandCardVariables(lead, spec.variables);
	assert(await prepareCommandCardVariables(lead, spec.variables));
	const { id } = await f.saveSettings({ ...input, ...scope, on: false, spec });
	assert.equal((await f.row(id))?.on, false);
	const { asking } = await f.saveSettings({ id, on: true });
	const card = await f.wire(asking!); assert.equal(card.kind, "commandCheck");
	assert.deepEqual(card.spec, spec);
	assert.equal((await f.row(id))?.allowed, null);
	assert.deepEqual(await f.answer(card), {});
	assert.equal((await f.row(id))?.allowed?.need, card.id);
}));

test("proposal author is fixed on the first card, id-only turn-on and later edit", () => fixture(async (f) => {
	const { text } = await f.propose(otherTeam, "fixed-author");
	f.frameRecords.agents[lead]!.name = "A later name";
	f.frameRecords.library.conversations[f.ids.current]!.agentId = otherLead;
	const id = text.match(/n\d+/)![0];
	const author = { team, agentId: lead, agentName: lead, conversationId: f.ids.current };
	const attributed = async (id: string, owner = f.ids.other) => {
		const card = await f.wire(id); assert.equal(card.kind, "commandCheck");
		assert.equal(card.agentId, author.agentId); assert.equal(card.agentName, author.agentName);
		assert.equal(card.conversationId, owner); assert.equal(card.lead, otherLead);
		return card;
	};
	const card = await attributed(id, author.conversationId), wakeupId = card.wakeupId;
	f.frameRecords.library.conversations[f.ids.current]!.agentId = lead;
	assert.deepEqual(await f.answer(card), {});
	const installed = (await f.row(wakeupId))!;
	assert.deepEqual(installed.createdBy, { kind: "proposal", need: id, proposer: author });
	assert.deepEqual(wakeUpRowFor(installed, { kind: "mac", authenticated: true }, 0)?.createdBy, { kind: "proposal", need: id });
	await f.off(wakeupId);
	const turnedOn = await f.saveSettings({ id: wakeupId, on: true });
	await attributed(turnedOn.asking!);
	const edited = await f.saveSettings({ ...input, id: wakeupId, projectId, team: otherTeam, title: "Edited", spec: { ...spec, variables: [] } });
	const recard = await attributed(edited.asking!);
	assert.equal(recard.wakeupTitle, "Edited");
	assert.deepEqual(await f.answer(recard), {});
}));

test("removing a proposer after a move cannot withdraw the target's fresh card", () => fixture(async (f) => {
	const { text } = await f.propose(otherTeam, "moving-target");
	const draft = await f.wire(text.match(/n\d+/)![0]); assert.equal(draft.kind, "commandCheck");
	assert.equal(draft.conversationId, f.ids.current);
	await f.answer(draft);
	await f.commit(async (tx) => {
		await putTeam(tx, { ...otherTeamFixture(f.ids), folder: f.alias });
		await disallowWakeups(tx, otherTeam, "The team moved.");
	});
	const { asking } = await f.saveSettings({ id: draft.wakeupId, on: true });
	const fresh = await f.wire(asking!); assert.equal(fresh.kind, "commandCheck");
	// This independent own-team card witnesses that Needs actually ran its generic withdrawal.
	const witness = await f.save(); await f.wire(witness.id);
	await f.commit((tx) => teamIn(tx, f.ids, { folder: f.alias, removedAt: 1 }));
	await f.putAway(f.ids.current, "archive", witness.id);
	assert.equal(await f.waiting(fresh.id), true);
	assert.equal(fresh.conversationId, f.ids.other);
	assert.equal(fresh.agentId, lead);
	assert.equal(await f.readAsking(draft.wakeupId), fresh.id);
	assert.deepEqual(await f.answer(fresh), {});
}));

for (const kind of ["archive", "delete"] as const) test(`generic ${kind} leaves no effective wait; the next ask can attach`, () => fixture(async (f) => {
	const original = await f.save(); await f.wire(original.id);
	const checkRows = async (asking: string | null) => {
		const views = await f.views();
		for (const view of [views?.mac, views?.device]) {
			const row = viewRows(view)?.find(({ id }) => id === original.wakeupId);
			assert(row, "the target's row is visible");
			assert.equal(row.asking, asking);
			assert.equal(row.allowed, false);
		}
	};
	await checkRows(original.id);
	await assert.rejects(f.runNow(original.wakeupId), { message: "Allow this wake-up first: its card is under Needs you." });
	await f.putAway(f.ids.current, kind, original.id);
	assert.equal((await f.row(original.wakeupId))?.asking, original.id, "generic Needs has no atomic withdrawal hook yet");
	// An archived current conversation has no active row; give the same lead a current conversation again.
	await f.commit((tx) => teamIn(tx, f.ids, { folder: f.alias, conversation: f.ids.earlier, earlier: [f.ids.current] }));
	const notWaiting = async () => {
		await checkRows(null);
		await assert.rejects(f.runNow(original.wakeupId), { message: "Turn this wake-up on first: it is off." });
		assert.equal((await f.row(original.wakeupId))?.allowed, null);
		assert.deepEqual(await f.saveSettings({ ...input, ...scope, id: original.wakeupId, spec: { ...spec, variables: [] } }),
			{ id: original.wakeupId, asking: null }, "an unchanged save never returns a dead asking id");
	};
	await notWaiting();
	if (kind === "archive") {
		await f.restart(); // Restart between generic withdrawal and the next write.
		await notWaiting();
	}
	await assert.rejects(f.answer(original), { message: GONE });
	const newCard = await f.reask(original.wakeupId);
	assert.notEqual(newCard.id, original.id);
	assert.equal((await f.wire(newCard.id)).conversationId, f.ids.earlier);
	assert.equal(await f.readAsking(original.wakeupId), newCard.id);
	assert.deepEqual(await f.answer(newCard), {});
}));

test("without a stored command check, other kinds keep their existing row bytes", () => fixture(async (f) => {
	const kind = "ordinary-comparison";
	defineWakeKind(kind, { isCheck: true, carriesOutsideText: false, check: async () => {},
		binding: async () => ({ digest: "fixture", handle: null }), run: async () => assert.fail("only projecting") });
	const id = await f.commit(async (tx) => {
		const { wakeup } = await saveWakeupIn(tx, { ...scope, ...input, kind, spec: {} });
		(await tx.doc(Wakeups)).items[wakeup.id]!.asking = "existing-other-kind-card";
		return wakeup.id;
	});
	const wake = (await f.row(id))!, views = await f.views();
	assert.equal(wake.asking, "existing-other-kind-card");
	assert.equal(JSON.stringify(viewRows(views?.mac)), JSON.stringify([wakeUpRowFor(wake, { kind: "mac", authenticated: true }, 0)]));
	assert.equal(JSON.stringify(viewRows(views?.device)), JSON.stringify([wakeUpRowFor(wake, { kind: "device", seesList: () => true }, 0)]));
	assert.equal(viewRows(views?.mac)?.[0]?.asking, wake.asking);
	assert.equal(viewRows(views?.device)?.[0]?.asking, wake.asking);
}));

test("Start fresh keeps earlier history, not the earlier conversation's waiting link", () => fixture(async (f) => {
	const earlier = await f.save(); await f.wire(earlier.id);
	await assert.rejects(f.reask(earlier.wakeupId), "a second card cannot replace a live card");
	await f.commit((tx) => teamIn(tx, f.ids, { folder: f.alias, conversation: f.ids.earlier, earlier: [f.ids.current] }));
	assert.equal(await f.waiting(earlier.id), true, "Start fresh does not archive or call generic Needs withdrawal");
	assert.equal(await f.readAsking(earlier.wakeupId), null);
	const current = await f.reask(earlier.wakeupId);
	assert.equal(await f.waiting(earlier.id), false);
	assert.equal((await f.row(earlier.wakeupId))?.asking, current.id);
	await assert.rejects(f.answer(earlier), { message: GONE });
}));
