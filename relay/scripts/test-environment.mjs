// Tests scripts/check-environment.mjs on environments written here, as GitHub's API describes them: nothing is asked of
// GitHub. One that passes, as docs/relay.md step 3 makes it, then each way one can fall short, and the script's exits.
//
//   npm run test-deploy

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { environmentFaults } from "./check-environment.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "check-environment.mjs");
const name = "relay-production";
const owner = "TheOwner";
const user = (login) => ({ type: "User", reviewer: { login, id: 1, type: "User" } });
const made = () => ({
	id: 1,
	name,
	can_admins_bypass: false,
	protection_rules: [
		{ id: 2, type: "required_reviewers", prevent_self_review: false, reviewers: [user(owner)] },
		{ id: 3, type: "branch_policy" },
	],
	deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
});
const onlyMain = () => ({ total_count: 1, branch_policies: [{ id: 4, name: "main", type: "branch" }] });
const faults = (change = () => {}, branches = onlyMain()) => {
	const environment = made();
	change(environment);
	return environmentFaults({ name, owner, environment, branches });
};

test("an environment made as step 3 says passes", () => {
	assert.deepEqual(faults(), []);
	// The owner's login in another case, and the list of branch rules as GitHub's documentation shows it, with no type.
	assert.deepEqual(environmentFaults({ name, owner: "theowner", environment: made(), branches: { branch_policies: [{ id: 4, name: "main" }] } }), []);
	// A wait timer, and preventing self-review, change nothing.
	assert.deepEqual(faults((e) => {
		e.protection_rules[0].prevent_self_review = true;
		e.protection_rules.push({ id: 5, type: "wait_timer", wait_timer: 5 });
	}), []);
});

test("one with a reviewer besides the owner is refused: any one approval lets a deploy go on", () => {
	const cases = [
		(e) => e.protection_rules[0].reviewers.push(user("someone")),
		(e) => e.protection_rules[0].reviewers.unshift(user("someone")),
		(e) => e.protection_rules[0].reviewers.push({ type: "Team", reviewer: { slug: "agents", name: "agents" } }),
		(e) => e.protection_rules[0].reviewers.push(user(owner)),
		(e) => e.protection_rules.push({ id: 6, type: "required_reviewers", reviewers: [user("someone")] }),
		(e) => e.protection_rules.push({ id: 6, type: "required_reviewers", reviewers: [] }),
	];
	for (const change of cases) assert.deepEqual(faults(change).map((f) => /besides/.test(f)), [true], String(change));
});

test("one that does not exist, or that GitHub did not describe, is refused", () => {
	for (const environment of [null, { message: "Not Found", status: "404" }, "", [], { ...made(), name: "relay-development" }]) {
		const found = environmentFaults({ name, owner, environment, branches: onlyMain() });
		assert.equal(found.length, 1);
		assert.match(found[0], /make it first/);
	}
});

test("one that does not wait for the owner's approval is refused", () => {
	const cases = [
		(e) => (e.protection_rules = [{ id: 3, type: "branch_policy" }]),
		(e) => (e.protection_rules = []),
		(e) => delete e.protection_rules,
		(e) => (e.protection_rules[0].reviewers = []),
		(e) => (e.protection_rules[0].reviewers = [user("someone")]),
		(e) => (e.protection_rules[0].reviewers = [{ type: "Team", reviewer: { slug: owner, name: owner } }]),
		(e) => (e.protection_rules[0].reviewers = [{ type: "User", reviewer: { login: `${owner}-bot` } }]),
		(e) => (e.protection_rules[0].type = "wait_timer"),
	];
	for (const change of cases) assert.deepEqual(faults(change).map((f) => /Required reviewers/.test(f)), [true], String(change));
});

test("one that lets administrators bypass it is refused, and so is one that does not say", () => {
	for (const value of [true, undefined, null, "false", 0]) {
		const found = faults((e) => (e.can_admins_bypass = value));
		assert.equal(found.length, 1, String(value));
		assert.match(found[0], /bypass/);
	}
});

test("one not limited to the branch main is refused", () => {
	const policies = [
		(e) => (e.deployment_branch_policy = null),
		(e) => delete e.deployment_branch_policy,
		(e) => (e.deployment_branch_policy = { protected_branches: true, custom_branch_policies: false }),
		(e) => (e.deployment_branch_policy = { protected_branches: false, custom_branch_policies: false }),
	];
	for (const change of policies) assert.deepEqual(faults(change).map((f) => /Selected branches/.test(f)), [true], String(change));
	const lists = [
		null,
		{ message: "Not Found" },
		{ branch_policies: [] },
		{ branch_policies: [{ name: "main", type: "branch" }, { name: "relay/*", type: "branch" }] },
		{ branch_policies: [{ name: "*", type: "branch" }] },
		{ branch_policies: [{ name: "main", type: "tag" }] },
		{ branch_policies: [{ name: "mai*", type: "branch" }] },
	];
	for (const branches of lists) assert.deepEqual(faults(() => {}, branches).map((f) => /branch main/.test(f)), [true], JSON.stringify(branches));
});

test("the release environment as it stands today would be refused on every count", () => {
	// Its rule allows tags v*, it has no reviewer, and administrators may bypass it (the read for #712).
	const found = environmentFaults({
		name: "release",
		owner,
		environment: { name: "release", can_admins_bypass: true, protection_rules: [{ id: 1, type: "branch_policy" }], deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } },
		branches: { total_count: 1, branch_policies: [{ id: 2, name: "v*", type: "tag" }] },
	});
	assert.equal(found.length, 3, found.join("\n"));
});

const folder = mkdtempSync(join(tmpdir(), "pi2-relay-test-environment-"));
after(() => rmSync(folder, { recursive: true, force: true }));

function run(environment, branches, args) {
	const environmentFile = join(folder, "environment.json");
	const branchesFile = join(folder, "branches.json");
	writeFileSync(environmentFile, typeof environment === "string" ? environment : JSON.stringify(environment));
	writeFileSync(branchesFile, JSON.stringify(branches));
	const result = spawnSync(process.execPath, [script, ...(args ?? [name, owner, environmentFile, branchesFile])], { encoding: "utf8" });
	return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

test("the script exits 0 for a protected environment and 1, with an error line each, for one that is not", () => {
	const good = run(made(), onlyMain());
	assert.equal(good.status, 0, good.output);
	assert.doesNotMatch(good.output, /::error::/);
	const loose = made();
	loose.can_admins_bypass = true;
	loose.protection_rules = [];
	const bad = run(loose, onlyMain());
	assert.equal(bad.status, 1, bad.output);
	assert.equal(bad.output.match(/^::error::/gm)?.length, 2, bad.output);
	const unreadable = run("not json", onlyMain());
	assert.equal(unreadable.status, 1, unreadable.output);
	assert.equal(run(made(), onlyMain(), [name]).status, 2);
});
