// Tests scripts/deploy.mjs without deploying anything: in a copy of relay/ in a temporary folder (its node_modules
// linked, engine/src/appattest.ts beside it as the bundle needs), with no Cloudflare variable in the environment, it
// builds both deployments as dry runs, and checks each refusal: a configuration that turns something on, a binding
// or a build step the relay does not have, a secret among the variables, production in neither of its two shapes (on
// workers.dev, as committed, or on one custom domain) or a mixture of them, a workers.dev address in the top level,
// production taking App Attest's development environment, other categories or another app's bundle id, source maps uploaded, an `unsafe` block
// of `false` or `null` values, a deploy with no token. That a `.env` file planted in relay/ is not read by Wrangler (it
// could send the token elsewhere). And what a real deploy shows of Wrangler's output (deploy-output.mjs), on Wrangler's
// own lines and through deploy.mjs with a stand-in Wrangler: the version, its errors, its status, never the account's
// subdomain, e-mail address or accounts (#1162).
//
//   npm run test-deploy

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { deployedVersion, failureLines, hideSubdomain } from "./deploy-output.mjs";

const relay = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const original = readFileSync(join(relay, "wrangler.jsonc"), "utf8");
let root;
let copy;

before(() => {
	root = mkdtempSync(join(tmpdir(), "pi2-relay-test-deploy-"));
	copy = join(root, "relay");
	cpSync(relay, copy, { recursive: true, filter: (path) => !/\/(node_modules|\.wrangler)(\/|$)/.test(path.slice(relay.length)) });
	symlinkSync(join(relay, "node_modules"), join(copy, "node_modules"));
	mkdirSync(join(root, "engine/src"), { recursive: true });
	cpSync(join(relay, "../engine/src/appattest.ts"), join(root, "engine/src/appattest.ts"));
	mkdirSync(join(root, "home"));
});

after(() => rmSync(root, { recursive: true, force: true }));

/** Runs the copy's deploy.mjs with a wrangler.jsonc changed by `change`, and gives its status and what it wrote. */
function deploy(args, change = (text) => text) {
	writeFileSync(join(copy, "wrangler.jsonc"), change(original));
	const run = spawnSync(process.execPath, [join(copy, "scripts/deploy.mjs"), ...args], {
		cwd: copy,
		env: { PATH: process.env.PATH ?? "", HOME: join(root, "home") },
		encoding: "utf8",
	});
	return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

/** `text` with `from` replaced by `to`, which must be there exactly once. */
function replace(text, from, to) {
	assert.equal(text.split(from).length, 2, `wrangler.jsonc holds ${JSON.stringify(from)} once`);
	return text.replace(from, to);
}

test("both deployments build as dry runs, wrangler.jsonc unedited; production on workers.dev says so", () => {
	const development = deploy(["development", "--dry-run"]);
	assert.equal(development.status, 0, development.output);
	assert.doesNotMatch(development.output, /production is on/);
	const production = deploy(["production", "--dry-run"]);
	assert.equal(production.status, 0, production.output);
	assert.match(production.output, /production is on its workers\.dev address, a relay for the owner alone/);
});

test("a .env file in relay/ is not read", () => {
	const planted = join(root, "planted.ndjson");
	writeFileSync(join(copy, ".env.development"), `WRANGLER_OUTPUT_FILE_PATH=${planted}\n`);
	try {
		const run = deploy(["development", "--dry-run"]);
		assert.equal(run.status, 0, run.output);
		assert.equal(existsSync(planted), false, "Wrangler took WRANGLER_OUTPUT_FILE_PATH from relay/.env.development");
	} finally {
		rmSync(join(copy, ".env.development"));
	}
});

test("a deploy with no token stops before Wrangler", () => {
	const run = deploy(["development"]);
	assert.equal(run.status, 1);
	assert.match(run.output, /CLOUDFLARE_API_TOKEN is not set/);
});

test("a deploy of production with no token stops before Wrangler, its shape checked", () => {
	const run = deploy(["production"]);
	assert.equal(run.status, 1);
	assert.match(run.output, /production is on its workers\.dev address/);
	assert.match(run.output, /CLOUDFLARE_API_TOKEN is not set/);
});

test("a wrong argument is refused", () => {
	assert.equal(deploy([]).status, 1);
	assert.equal(deploy(["staging", "--dry-run"]).status, 1);
});

/** A change to the development environment of wrangler.jsonc alone. */
function development(from, to) {
	return (text) => {
		const start = text.indexOf('"development": {');
		const end = text.indexOf('"production": {');
		return text.slice(0, start) + replace(text.slice(start, end), from, to) + text.slice(end);
	};
}

/** wrangler.jsonc with one more migration after v1, which every environment inherits. */
function migration(entry) {
	return (text) =>
		replace(
			text,
			'"migrations": [{ "tag": "v1", "new_sqlite_classes": ["Pairing", "AttestKey", "Address"] }],',
			`"migrations": [{ "tag": "v1", "new_sqlite_classes": ["Pairing", "AttestKey", "Address"] }, ${entry}],`,
		);
}

const refusals = [
	["Logpush on", (text) => replace(text, '"logpush": false,', '"logpush": true,'), /Logpush is not off/],
	["traces on", (text) => replace(text, '"traces": { "enabled": false }', '"traces": { "enabled": true }'), /traces and Issues are not all off/],
	["invocation logs on", (text) => replace(text, '"invocation_logs": false', '"invocation_logs": true'), /are not all off/],
	["preview addresses on", development('"preview_urls": false,\n\t\t\t"vars"', '"preview_urls": true,\n\t\t\t"vars"'), /preview and version addresses are not off/],
	["a build command", (text) => replace(text, '"main": "src/index.ts",', '"main": "src/index.ts",\n\t"build": { "command": "true" },'), /build step/],
	["a KV namespace", development('"tail_consumers": [],', '"tail_consumers": [],\n\t\t\t"kv_namespaces": [{ "binding": "KV", "id": "0123456789abcdef0123456789abcdef" }],'), /sets `kv_namespaces`/],
	["a tail consumer", development('"tail_consumers": [],', '"tail_consumers": [{ "service": "elsewhere" }],'), /sets `tail_consumers`/],
	["a fourth Durable Object", development('{ "name": "ADDRESSES", "class_name": "Address" }', '{ "name": "ADDRESSES", "class_name": "Address" },\n\t\t\t\t\t{ "name": "OTHER", "class_name": "Pairing" }'), /not exactly the relay's three/],
	["a secret among the variables", development('"APP_ATTEST_ENVIRONMENTS": "development",', '"APP_ATTEST_ENVIRONMENTS": "development",\n\t\t\t\t"ADDRESS_KEY": "not a secret any more, being here",'), /not the relay's settings, or are its secrets: ADDRESS_KEY/],
	["a class transferred from the production relay", migration('{ "tag": "v2", "transferred_classes": [{ "from": "Pairing", "from_script": "pi2-relay-production", "to": "Pairing" }] }'), /migrations are not the ones deploy.mjs expects/],
	["a deleted class", migration('{ "tag": "v2", "deleted_classes": ["Pairing"] }'), /migrations are not the ones deploy.mjs expects/],
	["a renamed class", migration('{ "tag": "v2", "renamed_classes": [{ "from": "Pairing", "to": "Pairings" }] }'), /migrations are not the ones deploy.mjs expects/],
	["a new tag", migration('{ "tag": "v2", "new_sqlite_classes": ["Other"] }'), /migrations are not the ones deploy.mjs expects/],
	["migrations of the development relay's own", development('"name": "pi2-relay-development",', '"name": "pi2-relay-development",\n\t\t\t"migrations": [{ "tag": "v1", "deleted_classes": ["Pairing"] }],'), /migrations are not the ones deploy.mjs expects/],
	["Node's modules on", (text) => replace(text, '"compatibility_flags": ["no_nodejs_compat", "no_nodejs_compat_v2"],', '"compatibility_flags": ["nodejs_compat"],'), /compatibility flags are not exactly/],
	["another compatibility flag", (text) => replace(text, '"compatibility_flags": ["no_nodejs_compat", "no_nodejs_compat_v2"],', '"compatibility_flags": ["no_nodejs_compat", "no_nodejs_compat_v2", "nodejs_compat"],'), /compatibility flags are not exactly/],
	["another compatibility date", (text) => replace(text, '"compatibility_date": "2026-11-01",', '"compatibility_date": "2026-11-02",'), /compatibility date is not 2026-11-01/],
	["a route on the development relay", development('"name": "pi2-relay-development",', '"name": "pi2-relay-development",\n\t\t\t"routes": [{ "pattern": "relay.example.com", "custom_domain": true }],'), /development relay has a route/],
	["a workers.dev address in the top level", (text) => replace(text, '"workers_dev": false,\n\t"preview_urls": false,', '"workers_dev": true,\n\t"preview_urls": false,'), /top level has a workers\.dev address/],
];

for (const [what, change, message] of refusals) {
	test(`a dry run refuses ${what}`, () => {
		const run = deploy(["development", "--dry-run"], change);
		assert.equal(run.status, 1, run.output);
		assert.match(run.output, message);
		assert.match(run.output, /not building the development relay/);
	});
}

/** A change to the production environment of wrangler.jsonc alone. */
function production(from, to) {
	return (text) => {
		const start = text.indexOf('"production": {');
		return text.slice(0, start) + replace(text.slice(start), from, to);
	};
}

const domain = '{ "pattern": "relay.example.com", "custom_domain": true }';
/** Production moved to a domain, as docs/relay.md's pull request for one does: a route, and workers.dev off. */
const withDomain = production('"workers_dev": true,', `"workers_dev": false,\n\t\t\t"routes": [${domain}],`);

test("the bundle id deploy.mjs holds production to is pi² for iPhone's, the app target's in its Xcode project (#1140)", () => {
	const script = readFileSync(join(relay, "scripts/deploy.mjs"), "utf8");
	const held = /const PRODUCTION_ATTEST = \{ APP_ATTEST_BUNDLE_ID: "([^"]+)"/.exec(script)?.[1];
	assert.equal(held, "dev.pi2.ios");
	// The app target's two configurations, Debug and Release, and no other target has it: each extension's is longer.
	const project = readFileSync(join(relay, "../iphone/pi2.xcodeproj/project.pbxproj"), "utf8");
	assert.equal(project.split(`PRODUCT_BUNDLE_IDENTIFIER = ${held};`).length - 1, 2);
});

test("production on one custom domain, with workers.dev off, builds as a dry run and says so", () => {
	const run = deploy(["production", "--dry-run"], withDomain);
	assert.equal(run.status, 0, run.output);
	assert.match(run.output, /production is on its custom domain/);
	assert.doesNotMatch(run.output, /workers\.dev address/);
});

test("the development relay is as it was: on workers.dev, a route refused, whatever production's shape", () => {
	const run = deploy(["development", "--dry-run"], withDomain);
	assert.equal(run.status, 0, run.output);
	assert.doesNotMatch(run.output, /production is on/);
});

// #1085 (the security read for #712, G1): what a dry run accepted and should not have.
const productionRefusals = [
	// #1162: the two shapes, and nothing between or beside them.
	["a custom domain and a workers.dev address", production('"workers_dev": true,', `"workers_dev": true,\n\t\t\t"routes": [${domain}],`), /a custom domain and a workers\.dev address/],
	["neither a custom domain nor a workers.dev address", production('"workers_dev": true,', '"workers_dev": false,'), /production has no address/],
	["`workers_dev` left out, taking the top level's", production('"workers_dev": true,\n', ""), /production has no address/],
	["a route that is not a custom domain, on workers.dev", production('"workers_dev": true,', '"workers_dev": true,\n\t\t\t"routes": ["relay.example.com/*"],'), /a route is not a custom domain/],
	["two custom domains", production('"workers_dev": true,', `"workers_dev": false,\n\t\t\t"routes": [${domain}, { "pattern": "relay.example.net", "custom_domain": true }],`), /more than one route/],
	["App Attest's development environment as well", production('"APP_ATTEST_ENVIRONMENTS": "production",', '"APP_ATTEST_ENVIRONMENTS": "development,production",'), /APP_ATTEST_ENVIRONMENTS is not "production"/],
	["App Attest's development environment alone", production('"APP_ATTEST_ENVIRONMENTS": "production",', '"APP_ATTEST_ENVIRONMENTS": "development",'), /APP_ATTEST_ENVIRONMENTS is not "production"/],
	["every App Attest category", production('"APP_ATTEST_CATEGORIES": "2,4,none",', '"APP_ATTEST_CATEGORIES": "1,2,3,4,5,6,10,none",'), /APP_ATTEST_CATEGORIES is not "2,4,none"/],
	// #1140: another app of the team, which the relay would then take for pi² for iPhone.
	["another app's bundle id", production('"APP_ATTEST_BUNDLE_ID": "dev.pi2.ios",', '"APP_ATTEST_BUNDLE_ID": "dev.pi2.ios.widgets",'), /APP_ATTEST_BUNDLE_ID is not "dev\.pi2\.ios"/],
	["another app's bundle id, on a domain", (text) => withDomain(production('"APP_ATTEST_BUNDLE_ID": "dev.pi2.ios",', '"APP_ATTEST_BUNDLE_ID": "dev.example.other",')(text)), /APP_ATTEST_BUNDLE_ID is not "dev\.pi2\.ios"/],
	["source maps uploaded", (text) => withDomain(replace(text, '"upload_source_maps": false,', '"upload_source_maps": true,')), /source maps would be uploaded/],
	["source maps uploaded, on workers.dev", (text) => replace(text, '"upload_source_maps": false,', '"upload_source_maps": true,'), /source maps would be uploaded/],
	["App Attest's development environment, on a domain", (text) => withDomain(replace(text, '"APP_ATTEST_ENVIRONMENTS": "production",', '"APP_ATTEST_ENVIRONMENTS": "development,production",')), /APP_ATTEST_ENVIRONMENTS is not "production"/],
	["an `unsafe` block of false values", production('"workers_dev": true,', '"workers_dev": true,\n\t\t\t"unsafe": { "metadata": { "flag": false } },'), /sets `unsafe`/],
	["an `unsafe` block of a null", production('"workers_dev": true,', '"workers_dev": true,\n\t\t\t"unsafe": { "metadata": { "flag": null } },'), /sets `unsafe`/],
];

for (const [what, change, message] of productionRefusals) {
	test(`a dry run of production refuses ${what}`, () => {
		const run = deploy(["production", "--dry-run"], change);
		assert.equal(run.status, 1, run.output);
		assert.match(run.output, message);
		assert.match(run.output, /not building the production relay/);
	});
}

// What a real deploy shows (#1162), on lines as Wrangler 4 prints them (its deploy, its triggers, its errors and the
// `whoami` it prints after an authentication error), with a made-up subdomain, account and address.
const succeeded = [
	"Total Upload: 412.20 KiB / gzip: 98.31 KiB",
	"Uploaded pi2-relay-production (3.21 sec)",
	"Deployed pi2-relay-production triggers (0.88 sec)",
	"  https://pi2-relay-production.owners-subdomain.workers.dev",
	"Current Version ID: 0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b",
].join("\n");
const failed = [
	"\u001b[31m✘ \u001b[41;31m[\u001b[41;97mERROR\u001b[41;31m]\u001b[0m A request to the Cloudflare API (/accounts/0123/workers/scripts/pi2-relay-production) failed.",
	"",
	"  Authentication error [code: 10000]",
	"",
	"Getting User settings...",
	"👋 You are logged in with an User API Token, associated with the email owner@example.com.",
	"│ Owner's Account │ 0123 │",
	'✘ [ERROR] Could not automatically register "owners-subdomain" as your `workers.dev` subdomain. Register a subdomain at https://dash.cloudflare.com/0123/workers/onboarding.',
	"✘ [ERROR] Creating a workers.dev subdomain for your account at https://owners-subdomain.workers.dev. Ok to proceed?",
].join("\n");

test("a deploy shows the version it deployed, not the address", () => {
	assert.equal(deployedVersion(succeeded), "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b");
	assert.equal(deployedVersion("Uploaded pi2-relay-production"), null);
	assert.equal(hideSubdomain(succeeded).includes("owners-subdomain"), false);
	assert.match(hideSubdomain(succeeded), /https:\/\/pi2-relay-production\.<subdomain>\.workers\.dev/);
	assert.equal(hideSubdomain("https://pi2-relay-production.owners-subdomain.fed.workers.dev"), "https://pi2-relay-production.<subdomain>.fed.workers.dev");
});

test("a failed deploy shows Wrangler's error lines and codes alone, the subdomain hidden", () => {
	const lines = failureLines(failed);
	assert.deepEqual(lines, [
		"✘ [ERROR] A request to the Cloudflare API (/accounts/0123/workers/scripts/pi2-relay-production) failed.",
		"Authentication error [code: 10000]",
		'✘ [ERROR] Could not automatically register "<subdomain>" as your `workers.dev` subdomain. Register a subdomain at https://dash.cloudflare.com/0123/workers/onboarding.',
		"✘ [ERROR] Creating a workers.dev subdomain for your account at https://<subdomain>.workers.dev. Ok to proceed?",
	]);
	const shown = lines.join("\n");
	for (const secret of ["owners-subdomain", "owner@example.com", "Owner's Account"]) assert.equal(shown.includes(secret), false, secret);
});

test("the rarer forms of the subdomain on an error line are hidden too", () => {
	const lines = failureLines(
		[
			"✘ [ERROR] Could not register 'owners-subdomain' as your workers.dev subdomain.",
			"✘ [ERROR] Could not register `owners-subdomain` as your `workers.dev` subdomain.",
			"✘ [ERROR] https://pi2-relay-production.owners_subdomain.workers.dev did not answer.",
			"✘ [ERROR] https://pi2-relay-production.owners-subdomain\u3002workers\u3002dev did not answer.",
			"✘ [ERROR] The token of someone@example.invalid cannot do this [code: 10000]",
		].join("\n"),
	);
	assert.deepEqual(lines, [
		"✘ [ERROR] Could not register '<subdomain>' as your workers.dev subdomain.",
		"✘ [ERROR] Could not register `<subdomain>` as your `workers.dev` subdomain.",
		"✘ [ERROR] https://pi2-relay-production.<subdomain>.workers.dev did not answer.",
		"✘ [ERROR] https://pi2-relay-production.<subdomain>\u3002workers\u3002dev did not answer.",
		"✘ [ERROR] The token of <e-mail> cannot do this [code: 10000]",
	]);
});

// deploy.mjs itself, end to end, with a stand-in for Wrangler in a copy of relay/ whose node_modules is the real one's
// entries linked one by one but for `.bin/wrangler`: so that a deploy.mjs that echoed Wrangler's output again, as
// before #1162, fails here. The stand-in reads what to do from CLOUDFLARE_ACCOUNT_ID, the one value of the test's own
// that deploy.mjs passes on; the token is a made-up one, and nothing reaches Cloudflare.
const STAND_IN = `#!/usr/bin/env node
const mode = process.env.CLOUDFLARE_ACCOUNT_ID;
const address = "  https://pi2-relay-production.zq-madeup-sub.workers.dev";
if (mode === "succeed") {
	console.log("Uploaded pi2-relay-production (1.00 sec)\\nDeployed pi2-relay-production triggers (0.50 sec)\\n" + address);
	console.log("Current Version ID: 0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b");
	process.exit(0);
}
if (mode === "signal") process.kill(process.pid, "SIGKILL");
console.log(address);
console.error("✘ [ERROR] A request to the Cloudflare API (/accounts/x/workers/scripts/pi2-relay-production) failed.\\n\\n  Authentication error [code: 10000]\\n");
console.log("Getting User settings...\\n👋 You are logged in with an User API Token, associated with the email someone@example.invalid.");
console.log("│ Account Name     │ Account ID │\\n│ Zq Madeup Account │ x          │");
process.exit(1);
`;

function standInDeploy(mode) {
	const stand = join(root, "stand-in");
	if (!existsSync(stand)) {
		cpSync(copy, stand, { recursive: true, filter: (path) => !path.slice(copy.length).startsWith("/node_modules") });
		writeFileSync(join(stand, "wrangler.jsonc"), original);
		const modules = join(relay, "node_modules");
		mkdirSync(join(stand, "node_modules/.bin"), { recursive: true });
		for (const entry of readdirSync(modules)) if (entry !== ".bin") symlinkSync(join(modules, entry), join(stand, "node_modules", entry));
		for (const entry of readdirSync(join(modules, ".bin"))) {
			if (entry !== "wrangler") symlinkSync(join(modules, ".bin", entry), join(stand, "node_modules/.bin", entry));
		}
		writeFileSync(join(stand, "node_modules/.bin/wrangler"), STAND_IN, { mode: 0o755 });
	}
	const run = spawnSync(process.execPath, [join(stand, "scripts/deploy.mjs"), "production"], {
		cwd: stand,
		env: { PATH: process.env.PATH ?? "", HOME: join(root, "home"), CLOUDFLARE_API_TOKEN: "made-up", CLOUDFLARE_ACCOUNT_ID: mode },
		encoding: "utf8",
	});
	return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

function showsNothingOfTheAccount(output) {
	for (const secret of ["zq-madeup-sub", "someone@example.invalid", "Zq Madeup Account", "Account Name"]) {
		assert.equal(output.includes(secret), false, `a deploy showed ${secret}:\n${output}`);
	}
}

test("a real deploy that succeeds shows its version, and nothing of Wrangler's that names the account", () => {
	const run = standInDeploy("succeed");
	assert.equal(run.status, 0, run.output);
	assert.match(run.output, /deploy: deployed: production, version 0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/);
	showsNothingOfTheAccount(run.output);
});

test("a real deploy that fails keeps Wrangler's status and shows its error lines alone", () => {
	const run = standInDeploy("fail");
	assert.equal(run.status, 1, run.output);
	assert.match(run.output, /deploy: wrangler: Authentication error \[code: 10000\]/);
	assert.match(run.output, /Wrangler failed \(exit 1\)/);
	showsNothingOfTheAccount(run.output);
	const killed = standInDeploy("signal");
	assert.equal(killed.status, 1, killed.output);
	showsNothingOfTheAccount(killed.output);
});
