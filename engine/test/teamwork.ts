// The unwired local work backend on its own SQLite session. No engine, sockets or Keychain.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, type Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { defaultProjectSettings, type Project, type Who } from "../src/projects.ts";
import { localWork, resolveLocalWorkItemIn, TeamWork, type LocalWorkTarget, type LocalWorkWrite } from "../src/teamwork.ts";
import { Work, type WorkAction, type WorkItem, type WorkState } from "../src/work.ts";

const project: Project = { id: "p-shop", name: "Shop", folder: null, repository: null, orchestratorId: "shop", conversation: 11, earlier: [], settings: defaultProjectSettings("new"), createdAt: 1, updatedAt: 1 };
const list = (owner: string): LocalWorkTarget => ({ project, list: `pi2:${owner}`, owner });
const shop = list(project.id), api = list("t-api"), web = list("t-web");
const person = { kind: "person" } as const;
const agent = (agentId: string, conversationId: number) => ({ kind: "agent" as const, agentId, conversationId });
const apiLead = agent("api", 21), worker = agent("worker", 31), other = agent("other", 41);
const title = (text: string) => ({ title: text });
const ref = (target: LocalWorkTarget, number = 1) => ({ list: target.list, number });

async function fixture(run: (f: {
	commit: <T>(edit: (tx: Tx) => Promise<T>) => Promise<T>;
	read: () => Harness; reopen: () => Promise<void>;
}) => Promise<void>): Promise<void> {
	const home = mkdtempSync(join(tmpdir(), "pi2-team-work-"));
	let harness: Harness | undefined;
	const read = () => harness!;
	async function reopen() {
		await harness?.close(context);
		harness = undefined;
		harness = await Harness.open(await openNodeSqliteStorage(join(home, "session.sqlite")), { registry: createRegistry(), models: createModels() }, context);
	}
	try {
		await reopen();
		await run({ commit: (edit) => read().commit(edit, context), read, reopen });
	} finally {
		try { await harness?.close(context); }
		finally { rmSync(home, { recursive: true, force: true }); }
	}
}

test("snapshot misses and invalid first filings do not create either document", () => fixture(async ({ commit, read, reopen }) => {
	for (const target of [api, shop]) {
		assert.deepEqual(await localWork.list(read(), context, target), []);
		await assert.rejects(localWork.show(read(), context, target, 1), /Unknown work item: #1/);
		// Catch the failure *inside* the commit so the test would see an inadvertently staged document.
		await commit(async (tx) => {
			await assert.rejects(localWork.applyIn(tx, target, "file", null, person, title(" ")), /1 to 200 characters/);
		});
	}
	await reopen();
	assert.equal(await read().snapshot(Work, context), undefined);
	assert.equal(await read().snapshot(TeamWork, context), undefined);
}));

test("two first filings in one commit keep both items", () => fixture(async ({ commit, read }) => {
	const filed = await commit((tx) => Promise.all(["First", "Second"].map((name) => localWork.applyIn(tx, api, "file", null, person, title(name)))));
	assert.deepEqual(filed.map(({ item }) => item.id), [1, 2]);
	assert.deepEqual((await localWork.list(read(), context, api)).map(({ id, title }) => [id, title]), [[1, "First"], [2, "Second"]]);
}));

test("resolver misses leave both drafts usable by ordinary document access", () => fixture(async ({ commit, read }) => {
	assert.equal(await read().snapshot(Work, context), undefined);
	assert.equal(await read().snapshot(TeamWork, context), undefined);
	await commit(async (tx) => {
		assert.equal(await resolveLocalWorkItemIn(tx, ref(shop)), undefined);
		assert.equal(await resolveLocalWorkItemIn(tx, ref(api)), undefined);
		assert.deepEqual((await tx.doc(Work)).projects, {});
		assert.deepEqual((await tx.doc(TeamWork)).lists, {});
		assert.equal((await localWork.applyIn(tx, api, "file", null, person, title("After the misses"))).item.id, 1);
	});
	assert.equal((await localWork.show(read(), context, api, 1)).title, "After the misses");
}));

test("each list owns its #1 and counter; the project's list stays in its old document", () => fixture(async ({ commit, read, reopen }) => {
	const file = (target: LocalWorkTarget, name: string) => commit((tx) => localWork.applyIn(tx, target, "file", null, person, title(name)));
	assert.equal((await file(shop, "Shop first")).item.id, 1);
	const projectBefore = JSON.stringify(await read().snapshot(Work, context));
	assert.equal(await read().snapshot(TeamWork, context), undefined);
	const first = await Promise.all([file(api, "API first"), file(web, "Web first")]);
	assert.deepEqual(first.map(({ item }) => item.id), [1, 1]);
	assert.equal((await file(api, "API second")).item.id, 2);
	await reopen();
	assert.equal(JSON.stringify(await read().snapshot(Work, context)), projectBefore);
	assert.equal((await localWork.show(read(), context, api, 1)).title, "API first");
	assert.equal((await localWork.show(read(), context, web, 1)).title, "Web first");
	assert.equal((await localWork.show(read(), context, shop, 1)).title, "Shop first");
	assert.deepEqual(Object.keys((await read().snapshot(TeamWork, context))!.lists).sort(), [api.list, web.list]);
	assert.equal((await file(api, "API third")).item.id, 3);
	assert.equal((await file(web, "Web second")).item.id, 2);
	assert.equal((await file(shop, "Shop second")).item.id, 2);
}));

test("two first filings across commits keep their numbers after closure and reopen", () => fixture(async ({ commit, read, reopen }) => {
	const file = (name: string) => commit((tx) => localWork.applyIn(tx, api, "file", null, person, title(name)));
	const first = await Promise.all([file("First"), file("Second")]);
	assert.deepEqual(first.map(({ item }) => item.id).sort(), [1, 2]);
	for (const { item } of first) await commit((tx) => localWork.applyIn(tx, api, "close", item.id, person, { as: "done" }));
	await reopen();
	assert.deepEqual((await localWork.list(read(), context, api, { states: ["done"] })).map(({ id }) => id), [1, 2]);
	assert.equal((await file("Third")).item.id, 3);
}));

test("the resolver sees the draft and follows only the exact local list, even without a live team", () => fixture(async ({ commit, read, reopen }) => {
	const publications: string[] = [];
	read().observeCommits({ advance: ({ changes }) => {
		for (const change of changes) if (change.type === "document") publications.push(`${change.record.kind}:${change.kind}`);
	}, end() {} });
	for (const target of [api, shop]) {
		await commit(async (tx) => {
			assert.equal(await resolveLocalWorkItemIn(tx, ref(target)), undefined);
			await localWork.applyIn(tx, target, "file", null, person, title(target.owner));
			assert.deepEqual(await resolveLocalWorkItemIn(tx, ref(target)), { title: target.owner, state: "open" });
			await localWork.applyIn(tx, target, "close", 1, person, { as: "done" });
			assert.deepEqual(await resolveLocalWorkItemIn(tx, ref(target)), { title: target.owner, state: "done" });
		});
	}
	assert.deepEqual(publications, ["pi2.teamWork:change", "pi2.work:change"]);
	// Reopen before resolving so the transaction has neither of its documents loaded yet.
	await reopen();
	await commit(async (tx) => {
		assert.deepEqual(await resolveLocalWorkItemIn(tx, ref(api)), { title: api.owner, state: "done" });
		assert.deepEqual(await resolveLocalWorkItemIn(tx, ref(shop)), { title: shop.owner, state: "done" });
		for (const missing of [ref(web), ref(api, 2), ref(api, 0), ref(api, 1.5), { list: "gh:example/api", number: 1 }]) {
			assert.equal(await resolveLocalWorkItemIn(tx, missing), undefined);
		}
	});
	await assert.rejects(localWork.list(read(), context, { ...api, owner: web.owner }), /not a work list kept by pi²/);
	await assert.rejects(localWork.list(read(), context, { ...api, list: shop.list, owner: shop.owner, project: { ...project, id: "p-elsewhere" } }), /not a work list kept by pi²/);
}));

test("the resolver distinguishes the #1 of each populated team list", () => fixture(async ({ commit }) => {
	await commit(async (tx) => {
		await localWork.applyIn(tx, api, "file", null, person, title("API first"));
		await localWork.applyIn(tx, web, "file", null, person, title("Web first"));
	});
	assert.deepEqual(await commit((tx) => Promise.all([resolveLocalWorkItemIn(tx, ref(api)), resolveLocalWorkItemIn(tx, ref(web))])), [
		{ title: "API first", state: "open" }, { title: "Web first", state: "open" },
	]);
}));

test("take races check the stored holder; a repeat by the winner writes nothing", () => fixture(async ({ commit, read }) => {
	const publications: string[] = [];
	read().observeCommits({ advance: ({ changes }) => {
		for (const change of changes) if (change.type === "document" && change.record.kind === "pi2.teamWork") publications.push(change.kind);
	}, end() {} });
	await commit((tx) => localWork.applyIn(tx, api, "file", null, person, title("Race")));
	const take = (by: Who) => commit((tx) => localWork.applyIn(tx, api, "take", 1, by, {}));
	const results = await Promise.allSettled([take(worker), take(other)]);
	assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
	const loser = results.find((result) => result.status === "rejected")!;
	assert.match(loser.reason.message, /is taken by .* in sub-chat/);
	const item = await localWork.show(read(), context, api, 1);
	const holder = item.takenBy!;
	const saved = await read().snapshot(TeamWork, context);
	assert.deepEqual(publications, ["change", "change"], "the observer saw the file and the winning take");
	publications.length = 0;
	assert.deepEqual((await take(agent(holder.agentId, holder.conversationId))).item, item);
	assert.deepEqual(publications, [], "the holder's repeat did not publish a document change");
	assert.deepEqual(await read().snapshot(TeamWork, context), saved);
}));

test("3.11 transitions keep state, holder, notes, result and tier in the selected list", () => fixture(async ({ commit, read }) => {
	const apply = (action: WorkAction, by: Who, args: Record<string, unknown> = {}, writing: LocalWorkWrite = {}) =>
		commit((tx) => localWork.applyIn(tx, api, action, action === "file" ? null : 1, by, args, writing));
	const act = async (action: WorkAction, by: Who, state: WorkState, held: Who = person, args?: Record<string, unknown>, writing?: LocalWorkWrite) => {
		const result = await apply(action, by, args, writing);
		assert.equal(result.item.state, state, action);
		assert.deepEqual(result.item.takenBy, held.kind === "person" ? null : { agentId: held.agentId, conversationId: held.conversationId }, action);
		assert.deepEqual(await localWork.show(read(), context, api, 1), result.item, action);
		return result;
	};
	assert.equal((await act("file", person, "open", person, { title: " Trial ", tier: 2 })).before, null);
	await assert.rejects(apply("assign", apiLead), /sub-chat was not started/);
	await act("assign", apiLead, "in_progress", worker, {}, { assigned: { agentId: worker.agentId, conversationId: worker.conversationId } });
	await assert.rejects(apply("wait", other), /Only the holder can wait/);
	const waiting = await act("wait", worker, "waiting", worker, { text: "Input" });
	assert.equal(waiting.before?.state, "in_progress");
	assert.equal(waiting.item.notes[0]?.text, "Input");
	await act("block", worker, "blocked", worker, { text: "Depends on another item" });
	await assert.rejects(apply("resume", agent("shop", 11), {}, { lead: apiLead }), /Only the holder can resume/);
	await assert.rejects(apply("resume", agent("api", 20), {}, { lead: apiLead }), /Only the holder can resume/);
	await act("resume", apiLead, "in_progress", worker, {}, { lead: apiLead });
	await act("release", apiLead, "open", person, {}, { lead: apiLead });
	await act("take", worker, "in_progress", worker);
	assert.equal((await act("finish", worker, "done", person, { text: "Finished it" })).item.result, "Finished it");
	assert.deepEqual(await localWork.list(read(), context, api, { states: ["open"] }), []);
	assert.deepEqual((await localWork.list(read(), context, api, { states: ["done"] })).map(({ id }) => id), [1]);
	await assert.rejects(apply("take", worker), /Reopen it first/);
	const { item } = await act("reopen", person, "open");
	assert.equal(item.result, null);
	assert.equal(item.closedAt, null);
	assert.deepEqual((await act("note", other, "open", person, { text: "Reopened" })).item.notes.map(({ text }) => text), ["Input", "Depends on another item", "Reopened"]);
	assert.equal((await act("edit", person, "open", person, title("Edited"))).item.title, "Edited");
	assert.equal((await act("classify", person, "open", person, { tier: 4 })).item.tier, 4);
	await act("close", person, "dropped", person, { as: "dropped" });
}));

test("rollback does not burn a number or create a document", () => fixture(async ({ commit, read }) => {
	const file = (tx: Tx) => localWork.applyIn(tx, api, "file", null, person, title("First"));
	await assert.rejects(commit(async (tx) => { await file(tx); throw new Error("roll back"); }), /roll back/);
	assert.equal(await read().snapshot(TeamWork, context), undefined);
	assert.equal((await commit(file)).item.id, 1);
	await assert.rejects(commit((tx) => localWork.applyIn(tx, api, "file", 1, person, title("Wrong id"))), /except file/);
	for (const id of [null, 0, 1.5]) {
		await assert.rejects(commit((tx) => localWork.applyIn(tx, api, "note", id, worker, { text: "Wrong id" })), /except file/);
	}
	await commit(async (tx) => { (await tx.doc(TeamWork)).lists[api.list]!.next = Number.MAX_SAFE_INTEGER; });
	await assert.rejects(commit(file), /cannot give out another number/);
	// Reject an invalid counter rather than silently replacing another item.
	await commit(async (tx) => { (await tx.doc(TeamWork)).lists[api.list]!.next = 1; });
	await assert.rejects(commit(file), /cannot give out another number/);
	assert.equal((await localWork.show(read(), context, api, 1)).title, "First");
}));

test("rollback of an edit and filing keeps the existing list and its next number", () => fixture(async ({ commit, read }) => {
	const file = (tx: Tx) => localWork.applyIn(tx, api, "file", null, person, title("New item"));
	assert.equal((await commit(file)).item.id, 1);
	const before = JSON.stringify(await read().snapshot(TeamWork, context));
	const rollBack = new Error("roll back existing list");
	await assert.rejects(commit(async (tx) => {
		assert.equal((await localWork.applyIn(tx, api, "edit", 1, person, title("Changed"))).item.title, "Changed");
		assert.equal((await file(tx)).item.id, 2);
		throw rollBack;
	}), (error) => error === rollBack);
	assert.equal(JSON.stringify(await read().snapshot(TeamWork, context)), before);
	assert.equal((await commit(file)).item.id, 2);
}));

test("committed reads strip the old class and return detached values", () => fixture(async ({ commit, read }) => {
	const { item } = await commit((tx) => localWork.applyIn(tx, shop, "file", null, person, title("Old")));
	const { tier: _, ...beforeTiers } = item;
	await commit(async (tx) => {
		(await tx.doc(Work)).projects[project.id]!.items["1"] = { ...beforeTiers, class: "local" } as unknown as WorkItem;
	});
	const [saved] = await localWork.list(read(), context, shop);
	assert.deepEqual(saved, { ...beforeTiers, tier: null });
	saved!.title = "A changed read";
	assert.deepEqual(await localWork.show(read(), context, shop, 1), { ...beforeTiers, tier: null });
}));
