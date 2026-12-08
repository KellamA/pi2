import assert from "node:assert/strict";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { projectLimits, wireProjectSpend } from "../src/projectlimits.ts";
import { Projects } from "../src/projects.ts";
import { Agents, Library } from "../src/state.ts";
import { STANDING_UNREADABLE, Teams } from "../src/teams.ts";
import { wakeAdmissionIn } from "../src/wakeadmission.ts";
import { lead, projectId, projectIn, team, teamIn, top, withWakeStore } from "./wakefixtures.ts";

await withWakeStore(async ({ commit, preview }) => {
	const ids = await commit(projectIn);
	const { root, earlier, current } = ids;
	const admit = (id: number, from?: Parameters<typeof wakeAdmissionIn>[2]) => commit((tx) => wakeAdmissionIn(tx, id, from));
	await commit((tx) => teamIn(tx, ids));
	assert.deepEqual(await admit(root), { kind: "legacy" }, "top is not a lead while the preview is off");
	assert.deepEqual(await admit(current), { kind: "hold", why: "preview" });
	await preview();
	assert.deepEqual(await admit(root), { kind: "lead", target: { projectId, team: projectId, lead: top, conversationId: root } });
	const destination = { kind: "lead", target: { projectId, team, lead, conversationId: current } };
	assert.deepEqual(await admit(current), destination);
	assert.deepEqual(await admit(earlier), destination, "an earlier conversation routes only to the current lead");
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
	const newlyHeld = await admit(earlier, { confirmed });
	assert.ok(newlyHeld.kind === "hold" && newlyHeld.why === "limit", "confirmation must not pass a newly crossed limit");
	assert.equal(newlyHeld.limit.limit, "planShare");
	assert.deepEqual(await admit(earlier, { confirmed: [...confirmed, newlyHeld.limit] }), destination);
	console.log("ok  only the person bypasses project limits; a Run Now receipt covers only its readings");
});
