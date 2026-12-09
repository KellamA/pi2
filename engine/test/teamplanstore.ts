import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineDoc, Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	consumeTeamDraftIn, invalidateTeamDraftsIn, prepareTeamDraftIn, readTeamDraftIn, recordTeamPlanReceiptIn, replayTeamPlanIn,
	teamDraftReady, type StoredTeamDraft, type TeamDraftKey, type TeamItemEvidence, type TeamPlanCards, type TeamPlanRef,
} from "../src/teamplanstore.ts";

const sessionDoc = <T extends JsonObject>(kind: string, initial: () => T) => defineDoc<T>({ kind, scope: "session", version: 1, initial, checkpointWhen: () => true });
const Cards = sessionDoc("test.teamPlanCards", () => ({ next: 1, live: {} as Record<string, string> }));
// Sentinels at the active documents' actual kinds, without registering any engine feature.
const active = ["teams", "projects", "agents", "library", "changes", "wakeups"].map((kind) => sessionDoc(`pi2.${kind}`, () => ({ marker: "" })));
const cards: TeamPlanCards = {
	async put(tx, _draft, item) {
		const doc = await tx.doc(Cards);
		const id = `n${doc.next++}`;
		doc.live[id] = item.key;
		return id;
	},
	async withdraw(tx, need) { delete (await tx.doc(Cards)).live[need]; },
};

async function withStore(run: (fixture: {
	commit: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
	restart: () => Promise<void>;
}) => Promise<void>) {
	const home = mkdtempSync(join(process.env.PI2_SCRATCH ?? tmpdir(), "teamplanstore-"));
	let harness: Harness | undefined;
	async function restart() {
		await harness?.close(context);
		harness = undefined;
		harness = await Harness.open(await openNodeSqliteStorage(join(home, "session.sqlite")),
			{ registry: createRegistry(), models: createModels() }, context);
	}
	try {
		await restart();
		await run({ commit: (fn) => harness!.commit(fn, context), restart });
	} finally {
		try { await harness?.close(context); }
		finally { rmSync(home, { recursive: true, force: true }); }
	}
}

const at = 1_000;
const hour = 3_600_000;
const requester = "person";
const scope = { action: "make", target: "p-test", projectId: "p-test", requester } as const;
const proposal = { id: "n-proposal", revision: 7, digest: "proposal-input" };
const key: TeamDraftKey = { scope: { ...scope, proposal }, input: { name: "Test", wakeups: [null, "check"] }, basis: "live-facts" };
const make = ({ plan }: TeamPlanRef, complete = true): Pick<StoredTeamDraft, "target" | "reserved" | "complete" | "changes"> & { items: TeamItemEvidence[] } => {
	const target = `team-${plan}`, wakeId = `wake-${plan}`;
	const items: TeamItemEvidence[] = [
		{ target, slot: { field: "folder" }, bindingDigest: "folder-binding", shownDigest: "folder-shown" },
		{ target, slot: { wakeId }, bindingDigest: "wake-binding", shownDigest: "wake-shown" },
	];
	return { target, reserved: { wakeId }, complete, changes: [{ target, field: "folder", before: null, after: "/folder", widens: true }], items };
};
const prepare = async (tx: Tx, draftKey = key, now = at) => (await prepareTeamDraftIn(tx, draftKey, now, cards, make))!;
const refOf = ({ plan, revision }: TeamPlanRef) => ({ plan, revision });
const read = (tx: Tx, ref: TeamPlanRef, now = at) => readTeamDraftIn(tx, ref, requester, now);
const answer = (tx: Tx, draft: StoredTeamDraft, index: number, allow = true) =>
	recordTeamPlanReceiptIn(tx, draft, requester, at, key.basis, draft.items[index], allow);

test("identical preparations reuse reserved ids, comparisons and cards, not their expiry", () => withStore(async ({ commit, restart }) => {
	const [draft, duplicate] = await Promise.all([
		commit((tx) => prepare(tx)),
		commit((tx) => prepareTeamDraftIn(tx, { ...key, input: { wakeups: [null, "check"], name: "Test" } }, at + 1, cards,
			() => assert.fail("unchanged draft assigned fresh reservations"))),
	]);
	assert.deepEqual(duplicate, draft);
	assert.equal(new Set(draft.items.map(({ key }) => key)).size, 2);
	await restart();
	assert.deepEqual(await commit((tx) => prepare(tx, key, at + 2)), draft);
	assert.deepEqual(await commit(async (tx) => ({ ...(await tx.doc(Cards)).live })), Object.fromEntries(draft.items.map(({ need, key }) => [need, key])));
	for (const changed of [
		{ ...key, scope: { ...key.scope, action: "set" as const } },
		{ ...key, scope: { ...key.scope, target: "different-team" } },
		{ ...key, scope: { ...key.scope, requester: "other-person" } },
		{ ...key, input: { name: "Test", wakeups: ["check", null] } },
		{ ...key, scope: { ...scope, proposal: { ...proposal, revision: 8 } } },
		{ ...key, scope: { ...scope, proposal: { ...proposal, digest: "changed-input" } } },
		{ ...key, basis: "changed-facts" },
	]) {
		const next = await commit((tx) => prepare(tx, changed));
		assert.notEqual(next.plan, draft.plan);
		assert.notEqual(next.items[0].need, draft.items[0].need);
	}
}));

test("pending cap is per project; expiry withdraws items and frees slots at exactly one hour", () => withStore(async ({ commit }) => {
	const first = await commit((tx) => prepare(tx));
	await commit(async (tx) => {
		for (let i = 1; i < 20; i++) assert.ok(await prepare(tx, { ...key, input: i }));
		assert.deepEqual(await prepare(tx, key, at + hour - 1), first);
		assert.equal(await prepare(tx, { ...key, input: 20 }, at + hour - 1), undefined);
		assert.ok(await prepare(tx, { ...key, scope: { ...scope, projectId: "other-project" } }, at + 1));
	});
	assert.equal(first.expiresAt, at + hour);
	assert.ok(await commit((tx) => read(tx, first, at + hour - 1)));
	await commit(async (tx) => {
		assert.equal(await read(tx, first, at + hour), undefined);
		const fresh = await prepare(tx, key, at + hour);
		assert.notEqual(fresh.plan, first.plan);
		assert.notEqual(fresh.items[0].key, first.items[0].key);
		assert.equal(Object.keys((await tx.doc(Cards)).live).length, 4);
	});
}));

test("receipt claims match the requester, revision, live basis and every part of one item", () => withStore(async ({ commit }) => {
	const draft = await commit((tx) => prepare(tx));
	const [item, other] = draft.items;
	await commit(async (tx) => {
		const record = (claim = item, ref: TeamPlanRef = draft, who = requester, basis = key.basis) =>
			recordTeamPlanReceiptIn(tx, ref, who, at, basis, claim, true);
		assert.equal(await record(item, { ...refOf(draft), revision: draft.revision + 1 }), false);
		assert.equal(await record(item, draft, "other-person"), false);
		assert.equal(await record(item, draft, requester, "stale"), false);
		assert.equal(await record({ ...item, key: other.key }), false);
		assert.equal(await record({ ...item, need: other.need }), false);
		for (const change of [{ bindingDigest: "different" }, { shownDigest: "different" }, { target: "other" }, { slot: other.evidence.slot }]) {
			assert.equal(await record({ ...item, evidence: { ...item.evidence, ...change } }), false);
		}
		assert.ok(await record());
		assert.deepEqual((await read(tx, draft))?.items[0].answer,
			{ allow: true, ...refOf(draft), key: item.key, need: item.need, evidence: item.evidence });
		assert.equal(await record(), false);
		assert.equal(teamDraftReady((await read(tx, draft))!, key.basis), false);
		assert.ok(await answer(tx, draft, 1, false));
		assert.equal(await answer(tx, draft, 1), false);
		assert.equal(teamDraftReady((await read(tx, draft))!, key.basis), false);
	});
	await assert.rejects(commit((tx) => consumeTeamDraftIn(tx, draft, requester, at, key.basis, {})), /This plan is no longer available/);
}));

test("invalidation withdraws atomically and discards receipts and reservations", () => withStore(async ({ commit, restart }) => {
	const draft = await commit((tx) => prepare(tx));
	const other = await commit((tx) => prepare(tx, { ...key, scope: { ...scope, target: "other-team" } }));
	await commit((tx) => answer(tx, draft, 0));
	const invalidate = (tx: Tx) => invalidateTeamDraftsIn(tx, at, cards.withdraw, (d) => d.scope.target === scope.target);
	await assert.rejects(commit(async (tx) => { await invalidate(tx); throw new Error("abort"); }), /abort/);
	assert.ok((await commit((tx) => read(tx, draft)))?.items[0].answer);
	assert.equal((await commit(async (tx) => Object.keys((await tx.doc(Cards)).live))).length, 4);
	await commit(invalidate);
	await restart();
	assert.equal(await commit((tx) => read(tx, draft)), undefined);
	assert.equal(await commit((tx) => answer(tx, draft, 1)), false);
	assert.deepEqual(await commit(async (tx) => Object.keys((await tx.doc(Cards)).live)), other.items.map(({ need }) => need));
	const fresh = await commit((tx) => prepare(tx));
	assert.notEqual(fresh.plan, draft.plan);
	assert.notDeepEqual(fresh.reserved, draft.reserved);
	assert.ok(fresh.items.every((item) => item.answer === undefined));
}));

test("consume survives SQLite reopen and replays only the visible compact result, with active documents unchanged", () => withStore(async ({ commit, restart }) => {
	const snapshot = (tx: Tx) => Promise.all(active.map(async (doc) => JSON.stringify(await tx.doc(doc))));
	const before = await commit(async (tx) => {
		for (const [i, doc] of active.entries()) (await tx.doc(doc)).marker = `sentinel-${i}`;
		return snapshot(tx);
	});
	const draft = await commit((tx) => prepare(tx));
	await commit(async (tx) => {
		for (const i of [0, 1]) {
			assert.ok(await answer(tx, draft, i));
			await cards.withdraw(tx, draft.items[i].need); // stand-in for the card claim
		}
	});
	await restart();
	const ready = (await commit((tx) => read(tx, draft)))!;
	assert.ok(teamDraftReady(ready, key.basis));
	assert.equal(teamDraftReady({ ...ready, complete: false }, key.basis), false);
	assert.equal(teamDraftReady(ready, "changed-basis"), false);
	const mismatched = structuredClone(ready);
	const receipt = mismatched.items[0].answer;
	assert.ok(receipt?.allow);
	receipt.revision += 1;
	assert.equal(teamDraftReady(mismatched, key.basis), false);
	const result = { teamId: draft.target, lead: "agent", conversation: 12 };
	await assert.rejects(commit(async (tx) => {
		await consumeTeamDraftIn(tx, draft, requester, at, key.basis, result);
		throw new Error("abort apply");
	}), /abort apply/);
	assert.deepEqual(await commit((tx) => read(tx, draft)), ready);
	await commit((tx) => consumeTeamDraftIn(tx, draft, requester, at, key.basis, result));
	await restart();
	await commit(async (tx) => {
		const ref = refOf(draft);
		assert.equal(await read(tx, ref), undefined);
		assert.equal(await replayTeamPlanIn(tx, ref, requester, async () => false), undefined);
		const unexpected = async () => assert.fail("visibility inspected an unavailable result");
		assert.equal(await replayTeamPlanIn(tx, { ...ref, revision: draft.revision + 1 }, requester, unexpected), undefined);
		assert.equal(await replayTeamPlanIn(tx, ref, "other-person", unexpected), undefined);
		await invalidateTeamDraftsIn(tx, at + hour * 2, cards.withdraw, () => true);
		assert.deepEqual(await replayTeamPlanIn(tx, ref, requester, async (_tx, entry) => entry.result !== null),
			{ ...ref, scope: key.scope, target: draft.target, result });
		assert.deepEqual(await snapshot(tx), before);
	});
	await assert.rejects(commit((tx) => consumeTeamDraftIn(tx, draft, requester, at, key.basis, result)), /This plan is no longer available/);
}));
