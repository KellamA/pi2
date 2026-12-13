// The unwired local source, with the same SQLite store and tree reads as the wake-up fixture.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import { Projects, type Who } from "../src/projects.ts";
import { Agents } from "../src/state.ts";
import { putTeam } from "../src/teams.ts";
import { localWork, TeamWork } from "../src/teamwork.ts";
import type { WakeTarget } from "../src/wakeadmission.ts";
import { Work } from "../src/work.ts";
import { bindLocalWorkSiteIn, readLocalWorkSnapshotIn, type LocalWorkSite } from "../src/workeventlocal.ts";
import { lead, otherLead, otherTeam, otherTeamFixture, projectId, projectIn, team, teamIn, top, withWakeStore } from "./wakefixtures.ts";

const topList = `pi2:${projectId}`, teamList = `pi2:${team}`, otherList = `pi2:${otherTeam}`;
const person = { kind: "person" } as const;
const failed = { state: "failed" };
const empty = { state: "complete", items: [] };
const targets = ({ root, current, other }: Awaited<ReturnType<typeof projectIn>>) => ({
	top: { projectId, team: projectId, lead: top, conversationId: root },
	own: { projectId, team, lead, conversationId: current },
	other: { projectId, team: otherTeam, lead: otherLead, conversationId: other },
});
const ownSite = { projectId, list: teamList, owner: team, lead };

type Store = Parameters<Parameters<typeof withWakeStore>[0]>[0];
async function bind(commit: Store["commit"], target: WakeTarget, list: string): Promise<LocalWorkSite> {
	const site = await commit((tx) => bindLocalWorkSiteIn(tx, target, list));
	assert.ok(site);
	return site;
}
const observe = (commit: Store["commit"], site: LocalWorkSite) => commit((tx) => readLocalWorkSnapshotIn(tx, site));
function barrier() {
	let release!: () => void;
	const wait = new Promise<void>((resolve) => { release = resolve; });
	return { wait, release };
}
async function fileIn(tx: Tx, owner: string, by: Who = person) {
	const project = (await tx.doc(Projects)).projects[projectId]!;
	return (await localWork.applyIn(tx, { project, list: `pi2:${owner}`, owner }, "file", null, by, { title: "Not wake-up text", text: "Nor this" })).item.id;
}

test("owned/inherited lists with duplicate numbers", () => withWakeStore(async ({ commit, preview, restart }) => {
	const ids = await commit(projectIn);
	await commit(async (tx) => {
		await teamIn(tx, ids);
		await putTeam(tx, { ...otherTeamFixture(ids), above: team, list: "above" });
		assert.equal(await fileIn(tx, projectId), 1);
		assert.equal(await fileIn(tx, team, { kind: "agent", agentId: lead, conversationId: ids.current }), 1);
	});
	await preview();
	const target = targets(ids);
	const topSite = await bind(commit, target.top, topList);
	const owned = await bind(commit, target.own, teamList);
	const shared = await bind(commit, target.other, teamList);
	assert.deepEqual(owned, ownSite);
	assert.deepEqual(shared, { ...owned, lead: otherLead });
	assert.deepEqual(topSite, { projectId, list: topList, owner: projectId, lead: top });
	await restart();
	assert.deepEqual(await observe(commit, topSite), { state: "complete", items: [{ number: 1, open: true, recorded: "person" }] });
	const onlyTeam = { state: "complete", items: [{ number: 1, open: true, recorded: "agent" }] };
	assert.deepEqual(await observe(commit, owned), onlyTeam);
	assert.deepEqual(await observe(commit, shared), onlyTeam);
	await commit(async (tx) => {
		assert.equal(await bindLocalWorkSiteIn(tx, target.other, otherList), undefined);
		assert.equal(await bindLocalWorkSiteIn(tx, target.own, lead), undefined); // Display name, not an id.
		assert.equal(await bindLocalWorkSiteIn(tx, target.own, ` ${teamList}`), undefined);
	});
}));

test("wrong project/retired owner/lost read refused", () => withWakeStore(async ({ commit, preview, read }) => {
	const ids = await commit(projectIn);
	const { top, own, other } = targets(ids);
	await commit(async (tx) => {
		await teamIn(tx, ids);
		await putTeam(tx, { ...otherTeamFixture(ids), above: team });
		await fileIn(tx, otherTeam);
		const projects = (await tx.doc(Projects)).projects;
		projects["p-another"] = { ...projects[projectId]!, id: "p-another", conversation: null };
	});
	await preview();
	const site = await bind(commit, own, otherList);
	const topSite = await bind(commit, top, otherList);
	const before = await read().snapshot(TeamWork, context);
	await commit(async (tx) => {
		for (const wrong of [{ ...own, projectId: "p-another" }, { ...own, lead: otherLead }, { ...own, team: otherTeam },
			{ ...own, conversationId: ids.earlier }, { ...other, team }]) {
			assert.equal(await bindLocalWorkSiteIn(tx, wrong, otherList), undefined);
		}
		assert.deepEqual(await readLocalWorkSnapshotIn(tx, { ...site, projectId: "p-another" }), failed);
		assert.deepEqual(await readLocalWorkSnapshotIn(tx, { ...site, owner: team }), failed);
	});
	// The owning team is still live and the list still readable by the top lead, but no longer by the old ancestor.
	await commit((tx) => putTeam(tx, otherTeamFixture(ids)));
	assert.deepEqual(await observe(commit, site), failed);
	assert.equal((await observe(commit, topSite)).state, "complete");
	// Detaching an owner also retires its old id even though both the record and the work row are still stored.
	await commit((tx) => putTeam(tx, { ...otherTeamFixture(ids), list: "above" }));
	assert.deepEqual(await observe(commit, topSite), failed);
	await commit((tx) => putTeam(tx, { ...otherTeamFixture(ids), removedAt: 2 }));
	assert.deepEqual(await observe(commit, topSite), failed);
	assert.equal(await commit((tx) => bindLocalWorkSiteIn(tx, top, otherList)), undefined);
	assert.deepEqual(await read().snapshot(TeamWork, context), before);
}));

test("empty complete; rollback never observed", () => withWakeStore(async ({ commit, preview, read, restart }) => {
	const ids = await commit(projectIn);
	await commit((tx) => teamIn(tx, ids));
	const target = targets(ids).own;
	assert.equal(await commit((tx) => bindLocalWorkSiteIn(tx, target, teamList)), undefined);
	await preview();
	const site = await bind(commit, target, teamList);
	assert.equal(await read().snapshot(TeamWork, context), undefined);
	assert.deepEqual(await observe(commit, site), failed);
	await commit(async (tx) => { (await tx.doc(TeamWork)).lists[teamList] = { items: {}, next: 1 }; });
	assert.deepEqual(await observe(commit, site), empty);
	const raised = new Error("rollback a filing");
	const staged = barrier(), finish = barrier();
	const writing = assert.rejects(commit(async (tx) => {
		await fileIn(tx, team);
		staged.release();
		await finish.wait;
		throw raised;
	}), raised);
	await Promise.race([staged.wait, writing]);
	const reading = observe(commit, site);
	finish.release();
	await writing;
	assert.deepEqual(await reading, empty);
	await restart();
	assert.deepEqual(await observe(commit, site), empty);
	assert.deepEqual((await read().snapshot(TeamWork, context))?.lists[teamList], { items: {}, next: 1 });
	await commit((tx) => fileIn(tx, team));
	assert.deepEqual(await observe(commit, site), { state: "complete", items: [{ number: 1, open: true, recorded: "person" }] });
	// Removing the stored list is not a successful empty observation and cannot advance a baseline.
	await commit(async (tx) => { delete (await tx.doc(TeamWork)).lists[teamList]; });
	assert.deepEqual(await observe(commit, site), failed);
}));

test("recorded person/agent, never display-name inference", () => withWakeStore(async ({ commit, preview, read }) => {
	const ids = await commit(projectIn);
	await commit(async (tx) => {
		await teamIn(tx, ids);
		const { agents } = await tx.doc(Agents);
		agents[lead]!.name = "Person";
		const agent = { kind: "agent", agentId: lead, conversationId: ids.current } as const;
		for (const by of [person, agent, person, agent, agent, person]) await fileIn(tx, projectId, by);
		const { items } = (await tx.doc(Work)).projects[projectId]!;
		items["2"]!.state = "in_progress";
		items["3"]!.state = "waiting";
		items["4"]!.state = "blocked";
		items["5"]!.state = "done";
		items["6"]!.state = "dropped";
		// A legacy display label and a broken attribution cannot prove authorship; later notes cannot either.
		Object.assign(items["3"]!, { filedBy: "Person", author: lead, notes: [{ by: agent, text: "not provenance", at: 2 }] });
		Object.assign(items["6"]!, { filedBy: { kind: "agent", name: "Person" } });
	});
	await preview();
	const site = await bind(commit, targets(ids).top, topList);
	const before = await read().snapshot(Work, context);
	assert.deepEqual(await observe(commit, site), { state: "complete", items: [
		{ number: 1, open: true, recorded: "person" },
		{ number: 2, open: true, recorded: "agent" },
		{ number: 3, open: true },
		{ number: 4, open: true, recorded: "agent" },
		{ number: 5, open: false, recorded: "agent" },
		{ number: 6, open: false },
	] });
	assert.deepEqual(await read().snapshot(Work, context), before);
	await commit(async (tx) => { (await tx.doc(Work)).projects[projectId]!.items["2"]!.id = 1; });
	assert.deepEqual(await observe(commit, site), failed); // A bad row cannot turn a partial observation into a complete one.
}));
