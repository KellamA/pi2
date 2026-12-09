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
	consumeTeamDraftIn, dropProjectTeamPlansIn, invalidateTeamDraftsIn, prepareTeamDraftIn, readTeamDraftIn, recordTeamPlanReceiptIn, replayTeamPlanIn,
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
const month = 30 * 24 * hour;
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
	assert.equal(await commit((tx) => readTeamDraftIn(tx, draft, "other-person", at)), undefined);
	assert.deepEqual(await commit(async (tx) => ({ ...(await tx.doc(Cards)).live })), Object.fromEntries(draft.items.map(({ need, key }) => [need, key])));
	for (const changed of [
		{ ...key, scope: { ...key.scope, action: "set" as const } },
		{ ...key, scope: { ...key.scope, target: "different-team" } },
		{ ...key, scope: { ...key.scope, requester: "other-person" } },
		{ ...key, input: { name: "Test", wakeups: ["check", null] } },
		{ ...key, scope: { ...scope, proposal: { ...proposal, id: "n-other-proposal" } } },
		{ ...key, scope: { ...scope, proposal: { ...proposal, revision: 8 } } },
		{ ...key, scope: { ...scope, proposal: { ...proposal, digest: "changed-input" } } },
		{ ...key, basis: "changed-facts" },
	]) {
		const next = await commit((tx) => prepare(tx, changed));
		assert.notEqual(next.plan, draft.plan);
		assert.notEqual(next.items[0].need, draft.items[0].need);
	}
}));

test("pending cap replaces only the requester's oldest; expiry frees slots at exactly one hour", () => withStore(async ({ commit }) => {
	const foreign = await commit((tx) => prepare(tx, { ...key, scope: { ...scope, requester: "other-person" } }));
	const first = await commit((tx) => prepare(tx));
	await commit(async (tx) => {
		const second = await prepare(tx, { ...key, input: 1 });
		for (let i = 2; i < 19; i++) assert.ok(await prepare(tx, { ...key, input: i }));
		assert.deepEqual(await prepare(tx, key, at + hour - 1), first);
		assert.equal(await prepare(tx, { ...key, scope: { ...scope, requester: "new-person" } }, at + hour - 1), undefined);
		assert.ok(await answer(tx, first, 0));
		assert.ok(await prepare(tx, { ...key, input: 20 }, at + hour - 1));
		assert.equal(await read(tx, first), undefined);
		assert.equal(await answer(tx, first, 1), false);
		assert.ok(await read(tx, second));
		assert.ok(await readTeamDraftIn(tx, foreign, "other-person", at));
		const { live } = await tx.doc(Cards);
		assert.equal(Object.keys(live).length, 40);
		assert.ok(first.items.every(({ need }) => !(need in live)));
		assert.ok(await prepare(tx, { ...key, scope: { ...scope, projectId: "other-project" } }, at + hour - 1));
	});
	await commit(async (tx) => {
		assert.equal(foreign.expiresAt, at + hour);
		assert.equal(await readTeamDraftIn(tx, foreign, "other-person", at + hour), undefined);
		const fresh = await prepare(tx, key, at + hour);
		assert.notEqual(fresh.plan, first.plan);
		assert.notEqual(fresh.items[0].key, first.items[0].key);
		assert.equal(Object.keys((await tx.doc(Cards)).live).length, 6);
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
	await commit((tx) => consumeTeamDraftIn(tx, draft, requester, at, key.basis, result));
	await restart();
	await commit(async (tx) => {
		const ref = refOf(draft);
		assert.equal(await read(tx, ref), undefined);
		assert.equal(await replayTeamPlanIn(tx, ref, requester, at, async () => false), undefined);
		const unexpected = async () => assert.fail("visibility inspected an unavailable result");
		assert.equal(await replayTeamPlanIn(tx, { ...ref, revision: draft.revision + 1 }, requester, at, unexpected), undefined);
		assert.equal(await replayTeamPlanIn(tx, ref, "other-person", at, unexpected), undefined);
		await invalidateTeamDraftsIn(tx, at + hour * 2, cards.withdraw, () => true);
		assert.deepEqual(await replayTeamPlanIn(tx, ref, requester, at + hour * 2, async () => true),
			{ ...ref, scope: key.scope, target: draft.target, consumedAt: at, result });
		assert.deepEqual(await snapshot(tx), before);
	});
	await assert.rejects(commit((tx) => consumeTeamDraftIn(tx, draft, requester, at, key.basis, result)), /This plan is no longer available/);
}));

const bare = (ref: TeamPlanRef) => ({ ...make(ref), items: [] });
const replay = (tx: Tx, ref: TeamPlanRef, now = at) => replayTeamPlanIn(tx, ref, requester, now, async () => true);

test("oversize drafts fail before putting or withdrawing any cards", () => withStore(async ({ commit }) => {
	const expired = await commit((tx) => prepare(tx));
	const untouched = { put: async () => assert.fail("put a card"), withdraw: async () => assert.fail("withdrew a card") };
	const refuse = { message: "This plan is too large. Make the change in smaller steps." };
	await assert.rejects(commit((tx) => prepareTeamDraftIn(tx, key, at + hour, untouched, (ref) => {
		const draft = make(ref);
		return { ...draft, items: Array(201).fill(draft.items[0]) };
	})), refuse);
	await assert.rejects(commit((tx) => prepareTeamDraftIn(tx, { ...key, input: "é".repeat(80_000) }, at + hour, untouched,
		(ref) => ({ ...make(ref), changes: [{ target: "t", field: "name", before: null, after: "é".repeat(60_000), widens: false }] }))), refuse);
	assert.deepEqual(await commit((tx) => read(tx, expired)), expired);
}));

test("a replay result is a flat record of scalars, at most 4 KiB", () => withStore(async ({ commit }) => {
	const draft = (await commit((tx) => prepareTeamDraftIn(tx, key, at, cards, bare)))!;
	for (const result of [null, [], { nested: { id: "x" } }, { nonfinite: Infinity }, { [Symbol()]: "id" }, { id: "é".repeat(2049) }]) {
		await assert.rejects(commit((tx) => consumeTeamDraftIn(tx, draft, requester, at, key.basis, result as never)), /Invalid team plan replay result/);
		assert.equal(await commit((tx) => replay(tx, draft)), undefined);
		assert.ok(await commit((tx) => read(tx, draft)));
	}
	const result = { id: "é".repeat(2043) + "a" }; // 4096 bytes with the JSON framing
	await commit((tx) => consumeTeamDraftIn(tx, draft, requester, at, key.basis, result));
	assert.deepEqual((await commit((tx) => replay(tx, draft)))?.result, result);
}));

test("consumed records expire after 30 days, keep 200 per project and drop with their project", () => withStore(async ({ commit, restart }) => {
	const [oldest, next, other] = await commit(async (tx) => {
		const use = async (draftKey: TeamDraftKey) => {
			const draft = (await prepareTeamDraftIn(tx, draftKey, at, cards, bare))!;
			await consumeTeamDraftIn(tx, draft, requester, at, key.basis, { id: draft.target });
			return refOf(draft);
		};
		const oldest = await use(key), next = await use(key);
		const other = await use({ ...key, scope: { ...scope, projectId: "other-project" } });
		for (let i = 2; i < 201; i++) await use(key);
		return [oldest, next, other];
	});
	await restart();
	const draft = await commit((tx) => prepare(tx));
	await commit(async (tx) => {
		assert.equal(await replay(tx, oldest), undefined);
		assert.ok(await replay(tx, next, at + month - 1));
		assert.ok(await replay(tx, other, at + month - 1));
		await dropProjectTeamPlansIn(tx, scope.projectId, cards.withdraw);
		assert.equal(await replay(tx, next), undefined);
		assert.equal(await read(tx, draft), undefined);
		assert.deepEqual(Object.keys((await tx.doc(Cards)).live), []);
		assert.ok(await replay(tx, other, at + month - 1));
		assert.equal(await replay(tx, other, at + month), undefined);
		assert.equal(await replay(tx, other, at), undefined);
		assert.ok((await prepare(tx)).revision > draft.revision);
	});
}));

test("racing applies commit exactly one active write; an aborted apply leaves neither write nor replay", () => withStore(async ({ commit }) => {
	const draft = (await commit((tx) => prepareTeamDraftIn(tx, key, at, cards, bare)))!;
	const apply = (id: string, abort = false) => commit(async (tx) => {
		(await tx.doc(active[0])).marker += id;
		await consumeTeamDraftIn(tx, draft, requester, at, key.basis, { id });
		if (abort) throw new Error("abort apply");
		return id;
	});
	const marker = () => commit(async (tx) => (await tx.doc(active[0])).marker);
	await assert.rejects(apply("aborted", true), /abort apply/);
	assert.equal(await marker(), "");
	assert.equal(await commit((tx) => replay(tx, draft)), undefined);
	const outcomes = await Promise.allSettled([apply("first"), apply("second")]);
	const winners = outcomes.flatMap((outcome) => outcome.status === "fulfilled" ? [outcome.value] : []);
	assert.equal(winners.length, 1);
	const loser = outcomes.find((outcome) => outcome.status === "rejected");
	assert.match(String(loser?.reason), /This plan is no longer available/);
	assert.equal(await marker(), winners[0]);
	assert.deepEqual((await commit((tx) => replay(tx, draft)))?.result, { id: winners[0] });
}));
