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
import { putTeam, Teams } from "../src/teams.ts";
import type { TeamWriteSite } from "../src/teamtool.ts";
import { VariableValues, variables } from "../src/variables.ts";
import { askWakeupIn, deleteWakeupIn, saveWakeupIn, wakeKind, Wakeups, type WakeCard } from "../src/wakeups.ts";
import { until } from "./patience.ts";
import { lead, otherLead, otherTeam, otherTeamFixture, projectId, projectIn, scope, team, teamIn, top, withWakeStore } from "./wakefixtures.ts";

const changed = { message: "This check no longer fits its folder or variables: edit it, then allow it again." };
const input = { title: "Poll", words: "Read the result", every: 3, tell: "fired", kind: "command", on: true,
	spec: { command: "  printf stand-in\n", variables: ["UNSET", "SET"], when: "changed" } } as const;
const spec = { ...input.spec, variables: [...input.spec.variables] };
const value = "variable-value-not-on-card";
assert.equal(wakeKind("command"), undefined);
registerCommandWakeKind();
registerCommandCheckCards();

function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
	return withWakeStore(async (store) => {
		const folder = realpathSync(mkdtempSync(join(tmpdir(), "pi2-checkcards-")));
		try { await run(await setup(store, folder)); }
		finally { rmSync(folder, { recursive: true, force: true }); }
	});
}
async function setup({ read, commit, preview }: Parameters<Parameters<typeof withWakeStore>[0]>[0], folder: string) {
	const ids = await commit(projectIn);
	const alias = join(folder, "effective");
	symlinkSync(folder, alias);
	await preview();
	await commit(async (tx) => {
		await teamIn(tx, ids, { folder: alias });
		await putTeam(tx, { ...otherTeamFixture(ids), above: team });
		(await tx.doc(Agents)).agents[lead]!.variables = [{ name: "SET", set: true }, { name: "UNSET", set: false }];
	});
	const library = (await read().snapshot(Library, context))!, agents = (await read().snapshot(Agents, context))!.agents;
	const host = { inbox: new Inbox(), conversations: () => library.conversations, features: [] } as unknown as Host;
	const events: unknown[] = [];
	const engine = { harness: read, context: () => context, library: () => library, agents: () => agents,
		broadcast(event: unknown) { events.push(event); }, log(...line: unknown[]) { events.push(line); } } as unknown as Engine;
	let raw: unknown = { SET: value };
	const values = new VariableValues({ async read() { return structuredClone(raw) as Record<string, unknown>; },
		async write(_, item) { raw = structuredClone(item); }, async delete() { raw = undefined; }, exclusive: async (_, change) => change() });
	await variables(host, engine, values).start!();
	await projects(host, engine).start!();
	await needs(host, engine).start!();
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
	return { answer, ids, commit, row, save, wire, alias, events, replaceAccount: () => { raw = { SET: value }; },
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
	await assert.rejects(f.answer(b), changed);
	assert.equal((await f.row(b.wakeupId))?.allowed, null);
	await f.commit(async (tx) => {
		await teamIn(tx, f.ids, { folder: f.alias });
		assert(await deleteWakeupIn(tx, scope, b.wakeupId, b.revision)); // Even a leftover card cannot approve a deleted row.
	});
	await assert.rejects(f.answer(b), changed);
	assert.equal(await f.row(b.wakeupId), undefined);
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
	await f.commit((tx) => putTeam(tx, otherTeamFixture(f.ids)));
	await assert.rejects(f.propose(otherTeam, "sibling"), changed);
	await assert.rejects(f.answer(card), changed);
	assert.equal(await f.row(card.wakeupId), undefined);
	await f.commit((tx) => putTeam(tx, { ...otherTeamFixture(f.ids), above: team }));
	assert.deepEqual(await f.answer(card), {});
	assert.equal((await f.row(card.wakeupId))?.allowed?.need, id);
	assert.equal((await f.row(card.wakeupId))?.team, otherTeam);
	const denied = await f.propose(team, "deny");
	const own = await f.wire(denied.text.match(/n\d+/)![0]); assert.equal(own.kind, "commandCheck");
	assert.deepEqual(await f.answer(own, false), {});
	assert.equal(await f.row(own.wakeupId), undefined);
}));
