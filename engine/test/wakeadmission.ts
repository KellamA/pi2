import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AgentDoc, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { Needs } from "../src/needs.ts";
import { projectLimits, wireProjectSpend } from "../src/projectlimits.ts";
import { Projects } from "../src/projects.ts";
import { copy } from "../src/reach.ts";
import { Agents, Library } from "../src/state.ts";
import { STANDING_UNREADABLE, Teams } from "../src/teams.ts";
import { checkQueuedWakeInput, leadSubmitGate, wakeAdmissionIn } from "../src/wakeadmission.ts";
import { lead, otherLead, otherTeam, otherTeamFixture, projectId, projectIn, team, teamIn, top, withWakeStore } from "./wakefixtures.ts";

async function stateIn(tx: Tx) {
	return { projects: (await tx.doc(Projects)).projects, tree: (await tx.doc(Teams)).projects,
		agents: (await tx.doc(Agents)).agents, chats: (await tx.doc(Library)).conversations };
}

await withWakeStore(async ({ commit, preview, read }) => {
	const ids = await commit(projectIn);
	const { root, earlier, current, other } = ids;
	const admit = (id: number, from?: Parameters<typeof wakeAdmissionIn>[2]) => commit((tx) => wakeAdmissionIn(tx, id, from));
	assert.deepEqual(await admit(root), { kind: "legacy" }, "a valid never-teamed project stays legacy");
	await commit((tx) => teamIn(tx, ids));
	assert.deepEqual(await admit(root), { kind: "legacy" }, "top is not a lead while the preview is off");
	assert.deepEqual(await admit(current), { kind: "hold", why: "preview" });
	await preview();
	assert.deepEqual(await admit(root), { kind: "lead", target: { projectId, team: projectId, lead: top, conversationId: root } });
	const destination = { kind: "lead", target: { projectId, team, lead, conversationId: current } };
	assert.deepEqual(await admit(current), destination);
	assert.deepEqual(await admit(earlier), destination, "an earlier conversation routes only to the current lead");

	const baseline = await commit(async (tx) => copy(await stateIn(tx)));
	const arrange = (change?: (state: Awaited<ReturnType<typeof stateIn>>) => void) => commit(async (tx) => {
		const state = await stateIn(tx);
		const saved = copy(baseline);
		state.projects[projectId] = saved.projects[projectId]!;
		state.tree[projectId] = saved.tree[projectId]!;
		state.chats[current] = saved.chats[current]!;
		state.agents[lead] = saved.agents[lead]!;
		change?.(state);
	});
	const row = ({ tree }: typeof baseline) => tree[projectId]!.teams[team]!;
	const project = ({ projects }: typeof baseline) => projects[projectId]!;
	const addOther = ({ tree }: typeof baseline, extra = {}) => {
		const entry = tree[projectId]!;
		entry.teams[otherTeam] = { ...otherTeamFixture(ids), ...extra };
		entry.members[otherLead] = otherTeam;
	};
	const cases: [string, number, "standing" | "paused" | "unreadable", (state: typeof baseline) => void][] = [
		["paused ancestor", current, "paused", (s) => { addOther(s, { paused: { at: 2, by: "person" } }); row(s).above = otherTeam; }],
		["removed ancestor", current, "standing", (s) => { addOther(s, { removedAt: 2 }); row(s).above = otherTeam; }],
		["current target is a sub-chat", current, "standing", (s) => { s.chats[current]!.parent = root; }],
		["current target is put away", current, "standing", (s) => { s.chats[current]!.archivedAt = 2; }],
		["project is archived", current, "standing", (s) => { project(s).archivedAt = 2; }],
		["project is deleted", current, "standing", (s) => { project(s).deletedAt = 2; }],
		["lead profile missing", current, "standing", (s) => { delete s.agents[lead]; }],
		["lead profile removed", current, "standing", (s) => { s.agents[lead]!.removedAt = 2; }],
		["current conversation runs as another agent", current, "standing", (s) => { s.chats[current]!.agentId = otherLead; }],
		["no current destination", earlier, "standing", (s) => { row(s).conversation = null; }],
		["destination in another lineage", earlier, "standing", (s) => { row(s).conversation = root; }],
		["destination only in earlier lineage", earlier, "standing", (s) => { row(s).conversation = other; project(s).earlier = [other]; }],
		["missing ancestor must not look like a flat project", root, "unreadable", (s) => { row(s).above = otherTeam; }],
		["wrong project on a resolved ancestor", current, "unreadable", (s) => { addOther(s, { projectId: "wrong" }); row(s).above = otherTeam; }],
		["wrong project where no teams are on", root, "unreadable", (s) => { row(s).projectId = "wrong"; row(s).removedAt = 2; }],
		["conflicting live placement must hold", current, "standing", (s) => { addOther(s); s.chats[current]!.projectAgentId = lead; s.chats[current]!.agentId = otherLead; }],
	];
	for (const [name, id, expected, change] of cases) {
		await arrange(change);
		if (expected === "unreadable") await assert.rejects(admit(id), { message: STANDING_UNREADABLE }, name);
		else assert.deepEqual(await admit(id), { kind: "hold", why: expected }, name);
	}
	await arrange();
	await commit((tx) => teamIn(tx, ids, { paused: { at: 2, by: "person" } }));
	assert.deepEqual(await admit(earlier, { person: true }), { kind: "hold", why: "paused" });
	await commit((tx) => teamIn(tx, ids, { removedAt: 3 }));
	assert.deepEqual(await admit(current), { kind: "hold", why: "standing" });
	assert.deepEqual(await admit(root), { kind: "legacy" }, "top is legacy when the last live team is gone");
	await commit((tx) => teamIn(tx, ids));

	await commit(async (tx) => {
		const { agents } = await tx.doc(Agents);
		agents.copy = { ...agents[lead]!, id: "copy", removedAt: 4 };
		(await tx.doc(Library)).conversations[current]!.projectAgentId = "copy";
		const entry = (await tx.doc(Teams)).projects[projectId]!;
		entry.teams["t-retained"] = { ...entry.teams[team]!, id: "t-retained", lead: "copy", removedAt: 4, conversation: null, earlier: [] };
		entry.members.copy = "t-retained";
	});
	assert.deepEqual(await admit(current, { person: true }), { kind: "hold", why: "standing" }, "removed projectAgentId still fences the lead's fallback agentId");
	await commit(async (tx) => {
		const { agents } = await tx.doc(Agents);
		delete agents.copy!.removedAt;
		const here = (await tx.doc(Library)).conversations[current]!;
		here.projectAgentId = lead;
		here.agentId = "copy";
	});
	assert.deepEqual(await admit(current), { kind: "hold", why: "standing" }, "agentId also fences when the project copy runs");
	await commit(async (tx) => {
		const here = (await tx.doc(Library)).conversations[current]!;
		here.agentId = lead;
		delete here.projectAgentId;
		(await tx.doc(Teams)).projects[projectId]!.members[lead] = "not-a-team";
	});
	await assert.rejects(admit(current), { message: STANDING_UNREADABLE });
	await commit((tx) => teamIn(tx, ids));
	console.log("ok  admission resolves current lineage, fences both durable identities, and throws on unreadable standing");

	let spending = 10;
	wireProjectSpend(async () => spending);
	const plans = () => [{ id: "demo", name: "Demo", plan: null, note: null, reports: "usage", fetchedAt: Date.now(), source: "usage", error: null, errorAt: null,
		windows: [{ id: "weekly", label: "This week", usedPercent: 90, resetsAt: null }] }];
	projectLimits({ features: [{ planLimits: plans }] } as unknown as Host, {} as Engine);
	await commit(async (tx) => {
		const p = (await tx.doc(Projects)).projects[projectId]!;
		p.settings.limits.dailySpend = 5;
		p.settings.limits.planShare = null;
		p.settings.withoutAsking.passLimits = true;
		(await tx.doc(Teams)).projects[projectId]!.teams[team]!.withoutAsking.passLimits = true;
		(await tx.doc(AgentDoc, current as unknown as ConversationId)).model = { provider: "demo", modelId: "demo-1" };
	});
	const refused = await admit(earlier);
	assert.ok(refused.kind === "hold" && refused.why === "limit");
	assert.equal(refused.limit.limit, "dailySpend");
	assert.deepEqual(await admit(earlier, { person: true }), destination);
	const confirmed = [refused.limit];
	spending = 20;
	assert.deepEqual(await admit(earlier, { confirmed }), destination);
	await commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.settings.limits.planShare = 80; });
	const documents = () => Promise.all([read().snapshot(Needs, context), read().snapshot(Projects, context)]);
	const beforeReceipt = await documents();
	const newlyHeld = await admit(earlier, { confirmed });
	assert.ok(newlyHeld.kind === "hold" && newlyHeld.why === "limit", "confirmation must not pass a newly crossed limit");
	assert.equal(newlyHeld.limit.limit, "planShare");
	assert.deepEqual(await documents(), beforeReceipt, "uncovered receipt writes neither a need nor project news");
	assert.deepEqual(await admit(earlier, { confirmed: [...confirmed, newlyHeld.limit] }), destination);
	const both = [...confirmed, newlyHeld.limit];
	const receipt = (readings: readonly unknown[]) => ({ person: false, confirmed: readings });
	const queued = (wakes: unknown, person = false) => commit((tx) => checkQueuedWakeInput(tx, current, { person, wakes }, [leadSubmitGate]));
	assert.equal(await queued([{ person: true }, receipt(both)]), true, "a valid mixed batch passes");
	const seen: boolean[] = [];
	const twoGates = (veto: boolean) => commit((tx) => checkQueuedWakeInput(tx, current,
		{ person: false, wakes: [{ person: true }, receipt(both)] }, [leadSubmitGate, async (_tx, _id, from) => {
			seen.push(from.person);
			if (veto && !from.person) return false;
		}]));
	assert.equal(await twoGates(true), false, "a second gate can hold the whole batch by vetoing one wake");
	assert.deepEqual(seen.splice(0), [true, false]);
	assert.equal(await twoGates(false), true, "without the veto both wakes are given");
	assert.deepEqual(seen, [true, false]);
	assert.equal(await queued([receipt(confirmed), receipt([newlyHeld.limit])]), false, "disjoint receipts must never pool their coverage");
	assert.equal(await queued([{ person: true }, receipt(confirmed)]), false, "a person's wake does not exempt a neighbor");
	for (const wakes of [null, [], [null], [{ person: "true" }], [{ person: true, confirmed: [] }],
		[receipt([...both, null])], [receipt(both.map(({ reason: _, ...reading }) => reading))]]) {
		assert.equal(await queued(wakes), false, "malformed wake provenance is automatic");
	}
	assert.equal(await queued([{ person: true }], true), false, "an invalid envelope is automatic too");
	await commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = null; });
	const planOnly = await admit(earlier);
	assert.ok(planOnly.kind === "hold" && planOnly.why === "limit", "automatic wake to earlier is held by the current model's plan window");
	assert.equal(planOnly.limit.limit, "planShare");
	assert.equal(planOnly.target.conversationId, current);
	console.log("ok  only the person bypasses project limits; a Run Now receipt covers only its readings");

	const script = { person: false };
	const mac = { person: true };
	const gate = (id: number, from: Parameters<typeof leadSubmitGate>[2], phase: Parameters<typeof leadSubmitGate>[4], kind: "submit" | "continue" = "submit") =>
		commit((tx) => leadSubmitGate(tx, id, from, kind, phase));
	for (const phase of ["preflight", "accept"] as const) {
		for (const kind of ["submit", "continue"] as const) await assert.rejects(gate(current, script, phase, kind), (error: Error & { data: { limit: typeof planOnly.limit } }) => {
			assert.equal(error.message, `Past the project's limit: ${planOnly.limit.reason}. Work already running carries on.`);
			assert.match(error.data.limit.id, /^[\da-f-]+$/);
			assert.deepEqual({ ...error.data.limit, id: planOnly.limit.id }, planOnly.limit);
			return true;
		});
	}
	assert.equal(await gate(current, script, "queued"), false, "placement holds instead of throwing the limit error");
	for (const from of [mac, { person: true, device: { mailbox: false } }, { person: true, device: { mailbox: true } }]) {
		assert.equal(await gate(current, from, "accept"), undefined);
		assert.equal(await gate(current, from, "queued"), undefined, "paired mailbox is the person's for limits, too");
		assert.equal(await gate(earlier, from, "queued"), false, "even person input cannot be placed at a moved destination");
	}
	for (const [reason, change] of [["paused", { paused: { at: 2, by: "person" } }], ["standing", { removedAt: 3 }]] as const) {
		await commit((tx) => teamIn(tx, ids, change));
		assert.equal(await gate(current, script, "accept"), undefined, `10(c) does not own the acceptance ${reason} fence`);
		assert.equal(await gate(current, mac, "queued"), false, `queued live origin does not bypass ${reason}`);
	}
	await arrange((s) => { row(s).above = otherTeam; });
	assert.equal(await gate(current, script, "queued"), false, "unreadable standing holds the item without failing the boundary");
	for (const phase of ["preflight", "accept"] as const) await assert.rejects(gate(current, script, phase), { message: STANDING_UNREADABLE });
	await commit(async (tx) => { await teamIn(tx, ids); (await tx.doc(Teams)).preview = { on: false, at: 4 }; });
	assert.equal(await gate(current, script, "accept"), undefined, "21 owns the preview refusal");
	assert.equal(await gate(current, mac, "queued"), false, "queued input cannot cross the preview fence");
	console.log("ok  lead submit gate limits acceptance, and holds placement without resuming or rerouting");
});
