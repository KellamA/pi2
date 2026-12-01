// Refuses a deploy into an environment that does not hold it back (#1092). relay.yml runs this in a job with no secret,
// before either deploying job asks for its environment, on what GitHub's API says of that environment:
//
//   node scripts/check-environment.mjs <environment> <owner> <environment.json> <branch-policies.json>
//
// It passes only when the environment is as docs/relay.md step 3 makes it: the owner its only required reviewer, no bypass for
// administrators, and deploys limited to the branch main and nothing else. Exits 1, with a line for each fault, otherwise.
// GitHub creates an environment a job names when it does not exist, with no protection at all; the owner makes both
// first, and this is the second fence behind that, for one made late, made wrong or loosened since.

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** What keeps `environment` from holding a deploy back, as sentences; none when it is as step 3 makes it. */
export function environmentFaults({ name, owner, environment, branches }) {
	const faults = [];
	if (!environment || typeof environment !== "object" || environment.name !== name) {
		return [`GitHub did not describe the environment ${name}: make it first (docs/relay.md, step 3).`];
	}
	const rules = Array.isArray(environment.protection_rules) ? environment.protection_rules : [];
	const reviewers = rules.filter((rule) => rule?.type === "required_reviewers").flatMap((rule) => (Array.isArray(rule.reviewers) ? rule.reviewers : []));
	const isOwner = (entry) => entry?.type === "User" && typeof entry.reviewer?.login === "string" && entry.reviewer.login.toLowerCase() === owner.toLowerCase();
	// The owner alone: any one reviewer's approval lets a deploy go on, so another reviewer, a team or a second rule
	// would let someone else approve it.
	if (!reviewers.some(isOwner)) faults.push(`${name} does not wait for ${owner}'s approval: add ${owner} under Required reviewers.`);
	else if (reviewers.length !== 1 || rules.filter((rule) => rule?.type === "required_reviewers").length !== 1) {
		faults.push(`${name} has required reviewers besides ${owner}, any of whom could approve a deploy: keep ${owner} alone.`);
	}
	if (environment.can_admins_bypass !== false) faults.push(`${name} lets administrators bypass its rules: untick "Allow administrators to bypass configured protection rules".`);
	const policy = environment.deployment_branch_policy;
	if (!policy || policy.custom_branch_policies !== true || policy.protected_branches !== false) {
		faults.push(`${name} is not limited to chosen branches: choose "Selected branches and tags" and allow the branch main alone.`);
	} else {
		const list = Array.isArray(branches?.branch_policies) ? branches.branch_policies : null;
		const onlyMain = list?.length === 1 && list[0]?.name === "main" && (list[0].type === undefined || list[0].type === "branch");
		if (!onlyMain) faults.push(`${name} allows more or other than the branch main: keep one rule, ref type Branch, name main.`);
	}
	return faults;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [name, owner, environmentFile, branchesFile] = process.argv.slice(2);
	if (!name || !owner || !environmentFile || !branchesFile) {
		console.error("Usage: node scripts/check-environment.mjs <environment> <owner> <environment.json> <branch-policies.json>");
		process.exit(2);
	}
	const parse = (file) => {
		try {
			return JSON.parse(readFileSync(file, "utf8"));
		} catch {
			return null;
		}
	};
	const faults = environmentFaults({ name, owner, environment: parse(environmentFile), branches: parse(branchesFile) });
	for (const fault of faults) console.log(`::error::${fault}`);
	if (faults.length > 0) {
		console.log(`Not deploying: ${name} would not hold the deploy back for ${owner} (docs/relay.md, step 3).`);
		process.exit(1);
	}
	console.log(`${name} waits for ${owner}'s approval, has no bypass for administrators, and allows only the branch main.`);
}
