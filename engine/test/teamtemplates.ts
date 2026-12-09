// Teams, piece 15 (#1385): the exact inert drafts, without an engine or any plan or approval state.
import assert from "node:assert/strict";
import { test } from "node:test";
import { expandTeamTemplate, type TeamDraft } from "../src/teamtemplates.ts";

const expected = {
	watcher: { template: "watcher", fields: { lookOver: "turn" } },
	lead: { template: "lead", fields: { list: "own" } },
	blank: { template: "blank" },
} satisfies Record<TeamDraft["template"], TeamDraft>;

test("Watcher proposes the turn route and no unfilled server, wake-up, or other setting", () => {
	assert.deepEqual(expandTeamTemplate("watcher"), expected.watcher);
});

test("Team lead proposes its own list, not a folder, repository, or unnamed workers", () => {
	assert.deepEqual(expandTeamTemplate("lead"), expected.lead);
});

test("Blank leaves every default to plan preparation", () => {
	assert.deepEqual(expandTeamTemplate("blank"), expected.blank);
});

test("No template reads or copies a caller's settings, reach, or approval", () => {
	const supplied = {
		lead: { agentId: "other-agent" },
		fields: { folder: "/different-folder", withoutAsking: { merge: true }, mcpServers: ["other-server"] },
		access: "full",
		readFolders: ["/private"],
		variables: ["OTHER_TOKEN"],
		commandRules: ["other-rule"],
		allowed: { need: "other-approval" },
	};
	for (const template of ["watcher", "lead", "blank"] as const) {
		// A JavaScript caller can pass more than the signature accepts. None of it belongs in the draft.
		assert.deepEqual(Reflect.apply(expandTeamTemplate, undefined, [template, supplied]), expected[template]);
	}
});

test("Filling a draft cannot change the next expansion", () => {
	for (const template of ["watcher", "lead", "blank"] as const) {
		const filled = expandTeamTemplate(template);
		(filled.fields ??= {}).withoutAsking = { merge: true };
		filled.lead = { agentId: "chosen-agent" };
		assert.deepEqual(expandTeamTemplate(template), expected[template]);
	}
});

test("An unknown name does not fall through to Blank", () => {
	assert.throws(() => Reflect.apply(expandTeamTemplate, undefined, ["constructor"]), /Unknown team template\./);
});
