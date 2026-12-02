// Tests scripts/deploy.mjs without deploying anything: in a copy of relay/ in a temporary folder (its node_modules
// linked, engine/src/appattest.ts beside it as the bundle needs), with no Cloudflare variable in the environment, it
// builds both deployments as dry runs, and checks each refusal: a configuration that turns something on, a binding
// or a build step the relay does not have, a secret among the variables, production in neither of its two shapes (on
// workers.dev, as committed, or on one custom domain) or a mixture of them, a workers.dev address in the top level,
// production taking App Attest's development environment, other categories or another app's bundle id (held to the
// setting of the app target in the Xcode project), source maps uploaded, an `unsafe` block
// of `false` or `null` values, JSX's factory or fragment, Python's modules or `dev` written (#1218), a deploy with no
// token. That a `.env` file planted in relay/ is not read by Wrangler (it
// could send the token elsewhere). And what a real deploy shows of Wrangler's output (deploy-output.mjs), on Wrangler's
// own lines and through deploy.mjs with a stand-in Wrangler: the version, its errors, its status, never the account's
// subdomain, e-mail address or accounts (#1162); the rarer forms, what the owner needs kept, no line dropped, no word
// shown that the filter before #1173 hid on a table of lines (that filter is kept here), a name too long for a pattern,
// a filter that fails, long lines and many names read in a time that grows with the output, and a failure to read
// Wrangler's output after it exited 0 (#1173); only a known package's version kept, only a permission's name kept in
// quotes, a long line cut and read in a bounded heap (#1218).
//
//   npm run test-deploy

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { deployedVersion, deployReport, failureLines, hideSubdomain, reportSafely } from "./deploy-output.mjs";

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
	// #1218: the four keys Wrangler fills in itself, held to what it fills in.
	["a JSX factory", development('"tail_consumers": [],', '"tail_consumers": [],\n\t\t\t"jsx_factory": "h",'), /sets `jsx_factory`/],
	["a JSX fragment", (text) => replace(text, '"main": "src/index.ts",', '"main": "src/index.ts",\n\t"jsx_fragment": "Fragment",'), /sets `jsx_fragment`/],
	["Python modules", development('"tail_consumers": [],', '"tail_consumers": [],\n\t\t\t"python_modules": { "exclude": ["**/*.pyc", "src/**"] },'), /sets `python_modules`/],
	["`dev` on every address", (text) => replace(text, '"main": "src/index.ts",', '"main": "src/index.ts",\n\t"dev": { "ip": "0.0.0.0" },'), /sets `dev`/],
	["a port for `dev`", (text) => replace(text, '"main": "src/index.ts",', '"main": "src/index.ts",\n\t"dev": { "port": 8787 },'), /sets `dev`/],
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
	// The setting of the app target itself, in each of its configurations (#1173): not a count of the lines that match.
	const project = readFileSync(join(relay, "../iphone/pi2.xcodeproj/project.pbxproj"), "utf8");
	const section = /\/\* Begin PBXNativeTarget section \*\/\n([\s\S]*?)\/\* End PBXNativeTarget section \*\//.exec(project)?.[1] ?? "";
	const apps = [...section.matchAll(/^\t\t([0-9A-F]{24})\b/gm)].map((target) => pbxObject(project, target[1])).filter((target) => /^\t*productType = "com\.apple\.product-type\.application";$/m.test(target));
	assert.equal(apps.length, 1, "the Xcode project has one app target");
	const list = pbxObject(project, /^\t*buildConfigurationList = ([0-9A-F]{24})\b/m.exec(apps[0])?.[1]);
	const configurations = [.../^\t*buildConfigurations = \(([^)]*)\);$/m.exec(list)?.[1].matchAll(/[0-9A-F]{24}/g) ?? []].map((id) => pbxObject(project, id[0]));
	assert.deepEqual(configurations.map((configuration) => /^\t*name = (\w+);$/m.exec(configuration)?.[1]).sort(), ["Debug", "Release"]);
	for (const configuration of configurations) {
		assert.equal(/^\t*PRODUCT_BUNDLE_IDENTIFIER = "?([^";]+)"?;$/m.exec(configuration)?.[1], held);
		// Nothing that would give a build another id: a setting for one SDK or architecture only
		// (`"PRODUCT_BUNDLE_IDENTIFIER[sdk=iphoneos*]"`), or an .xcconfig file under the configuration.
		assert.doesNotMatch(configuration, /PRODUCT_BUNDLE_IDENTIFIER\[/);
		assert.doesNotMatch(configuration, /baseConfigurationReference/);
	}
});

/** The object of a `project.pbxproj` with this id: what is between its `{` and the `};` at its own indent. */
function pbxObject(project, id) {
	const start = new RegExp(`^(\\t*)${id}(?: /\\*[^\\n]*?\\*/)? = \\{$`, "m").exec(project);
	assert.ok(start !== null, `the Xcode project has an object ${id}`);
	const end = project.indexOf(`\n${start[1]}};`, start.index);
	assert.ok(end !== -1, `the Xcode project's object ${id} ends`);
	return project.slice(start.index + start[0].length, end);
}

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
	"┌─────────────────┬────────────┐",
	"│ Account Name    │ Account ID │",
	"├─────────────────┼────────────┤",
	"│ Owner's Account │ 0123       │",
	"└─────────────────┴────────────┘",
	'✘ [ERROR] Could not automatically register "owners-subdomain" as your `workers.dev` subdomain. Register a subdomain at https://dash.cloudflare.com/0123/workers/onboarding.',
	"✘ [ERROR] Creating a workers.dev subdomain for your account at https://owners-subdomain.workers.dev. Ok to proceed?",
].join("\n");

test("a deploy shows the version it deployed, not the address", () => {
	assert.equal(deployedVersion(succeeded), "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b");
	assert.equal(deployedVersion("Uploaded pi2-relay-production"), null);
	assert.equal(hideSubdomain(succeeded.split("\n")[3]), "  https://pi2-relay-production.<subdomain>.workers.dev");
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

// #1173: what the read of #1164 found the filter let through, and what it hid that the owner needs. Made-up names only.
test("the subdomain written bare after the word, or in an API path, is hidden; the plain words after it stay", () => {
	assert.deepEqual(
		failureLines(
			[
				"✘ [ERROR] The subdomain zq-madeup-sub is taken [code: 10031]",
				"✘ [ERROR] Your subdomain: zqmadeup.",
				"✘ [ERROR] No subdomain named zqmadeup could be found [code: 10007]",
				"✘ [ERROR] A request to the Cloudflare API (/accounts/0123/workers/subdomains/zq-madeup-sub) failed.",
				"✘ [ERROR] Subdomain is unavailable, please try a different subdomain.",
				"✘ [ERROR] You need to register a workers.dev subdomain before publishing to workers.dev",
				"✘ [ERROR] Could not register the subdomain for your account [code: 10000]",
			].join("\n"),
		),
		[
			"✘ [ERROR] The subdomain <subdomain> is taken [code: 10031]",
			"✘ [ERROR] Your subdomain: <subdomain>.",
			"✘ [ERROR] No subdomain named <subdomain> could be found [code: 10007]",
			"✘ [ERROR] A request to the Cloudflare API (/accounts/0123/workers/subdomains/<subdomain>) failed.",
			"✘ [ERROR] Subdomain is unavailable, please try a different subdomain.",
			"✘ [ERROR] You need to register a workers.dev subdomain before publishing to workers.dev",
			"✘ [ERROR] Could not register the subdomain for your account [code: 10000]",
		],
	);
});

test("what the owner needs on a failed deploy stays: a quoted permission's name, wrangler@<version>", () => {
	const lines = [
		"✘ [ERROR] The token lacks 'Workers Scripts: Edit', which setting the workers.dev subdomain needs [code: 10000]",
		'✘ [ERROR] The token lacks "Account Settings: Read" to read the subdomain [code: 10000]',
		"✘ [ERROR] The subdomain isn't set; the subdomain Workers Scripts: Edit needs is missing.",
		"✘ [ERROR] wrangler@4.166.0 could not reach the API [code: 10013]",
		"✘ [ERROR] Install @cloudflare/workers-types@4.20261101.0 first.",
	];
	assert.deepEqual(failureLines(lines.join("\n")), lines);
	// An e-mail address beside them is still hidden, and the sentence's full stop kept.
	assert.deepEqual(failureLines("✘ [ERROR] wrangler@4.166.0 ran as someone.else+deploy@mail.example.invalid."), ["✘ [ERROR] wrangler@4.166.0 ran as <e-mail>."]);
});

test("only a known package's version stays: an address that looks like one is hidden (#1218)", () => {
	const kept = "✘ [ERROR] wrangler@4.166.0, wrangler@4.0.0-rc.1, workerd@1.20261101.0 and @cloudflare/vitest-pool-workers@0.9.1 [code: 1]";
	assert.deepEqual(failureLines(kept), [kept]);
	assert.deepEqual(
		failureLines("✘ [ERROR] owner@1.2.3, owner@1.2.3-mail.example.com, wrangler@1.2.3-mail.example.com, wrangler@1.2.3+zq and zq@cloudflare/x@1.2.3 [code: 1]"),
		["✘ [ERROR] <e-mail>, <e-mail>, <e-mail>, <e-mail> and <e-mail>@1.2.3 [code: 1]"],
	);
	// #1218's security read: an address written straight after a known package's version, the same with more name
	// before its `@`, a pre-release that is not npm's, and a name of Cloudflare's scope that is not one of its packages.
	assert.deepEqual(
		failureLines(
			[
				"✘ [ERROR] wrangler@4.166.0@example.com, wrangler@4.0.0-rc.1@example.com, wrangler@4.166.0.@example.com [code: 1]",
				"✘ [ERROR] wrangler@1.2.3-owner@example.com, wrangler@1.2.3-owner.name@example.com, @cloudflare/x@1.2.3-owner@example.com [code: 1]",
				"✘ [ERROR] wrangler@4.166.0-zqsecret, @cloudflare/zqcorp@1.2.3, @cloudflare/owner.example.com@1.2.3 [code: 1]",
			].join("\n"),
		),
		[
			"✘ [ERROR] <e-mail>@example.com, <e-mail>@example.com, <e-mail>.@example.com [code: 1]",
			"✘ [ERROR] <e-mail>@example.com, <e-mail>@example.com, @<e-mail>@example.com [code: 1]",
			"✘ [ERROR] <e-mail>, @<e-mail>, @<e-mail> [code: 1]",
		],
	);
});

test("an address broken across two lines is hidden on both, wherever it breaks", () => {
	const broken = [
		["https://pi2-relay-production.zq-made", "  up-sub.workers.dev", "https://pi2-relay-production.<subdomain>", "<subdomain>.workers.dev"],
		["https://pi2-relay-production.zq-madeup-sub.", "workers.dev", "https://pi2-relay-production.<subdomain>.", "workers.dev"],
		["https://pi2-relay-production.zq-madeup-sub.work", "ers.dev", "https://pi2-relay-production.<subdomain>.work", "ers.dev"],
		["https://pi2-relay-production.zq-madeup-sub", ".workers.dev", "https://pi2-relay-production.<subdomain>", ".workers.dev"],
		["https://", "zq-madeup-sub.workers.dev", "https://", "<subdomain>.workers.dev"],
	];
	for (const [first, second, shownFirst, shownSecond] of broken) {
		assert.deepEqual(failureLines(`✘ [ERROR] At ${first}\n${second} [code: 1]`), [`✘ [ERROR] At ${shownFirst}`, `${shownSecond} [code: 1]`]);
		// The second line is not an error line: not shown, but the first is still hidden.
		assert.equal(failureLines(`✘ [ERROR] At ${first}\n${second} did not answer.`).join("\n").includes("zq-made"), false, first);
	}
});

test("the subdomain and the accounts' names Wrangler's output names anywhere are hidden wherever they stand on an error line", () => {
	const output = [
		"Deployed pi2-relay-production triggers (0.50 sec)",
		"  https://pi2-relay-production.zqmadeup.workers.dev",
		"✘ [ERROR] zqmadeup is not yours [code: 10031]",
		"✘ [ERROR] Zq Madeup Account may not deploy pi2-relay-production [code: 10000]",
		"✘ [ERROR] Zq Other Account, Zq Listed Account and Zq Member Account are not it.",
		"✘ [ERROR] owner@example.com's Account is not it either.",
		"Getting User settings...",
		"👋 You are logged in with an Account API Token, associated with the account Zq Madeup Account.",
		"┌──────────────────┬────────────┐",
		"│ Account Name     │ Account ID │",
		"├──────────────────┼────────────┤",
		"│ Zq Other Account │ 0123       │",
		"├──────────────────┼────────────┤",
		"│ owner@example.com's Account │ 4567 │",
		"└──────────────────┴────────────┘",
		"Available accounts are (`<name>`: `<account_id>`):",
		"  `Zq Listed Account`: `89ab`",
		"  `(redacted)`: `cdef`",
		'🎢 Membership roles in "Zq Member Account": Contact account super admin to change your permissions.',
	].join("\n");
	assert.deepEqual(failureLines(output), [
		"✘ [ERROR] <subdomain> is not yours [code: 10031]",
		"✘ [ERROR] <account> may not deploy pi2-relay-production [code: 10000]",
		"✘ [ERROR] <account>, <account> and <account> are not it.",
		"✘ [ERROR] <account> is not it either.",
	]);
	// A name is hidden as a whole word: a longer word that starts with it stays.
	assert.deepEqual(failureLines("https://zq.workers.dev\n✘ [ERROR] zq zqs zq-relay (zq) [code: 1]"), ["✘ [ERROR] <subdomain> zqs zq-relay (<subdomain>) [code: 1]"]);
});

test("no rule drops a line or adds one", () => {
	const output = [failed, succeeded, "✘ [ERROR] subdomain", "✘ [ERROR] \"\" '' `` [code: 2]", "[code: 3] https://x.workers.dev", "✘ [ERROR] a@b.c", ""].join("\n");
	const errorLines = output.split("\n").filter((line) => /\[ERROR\]|\[code: \d+\]/.test(line.replace(/\u001b\[[0-9;]*m/g, "")));
	assert.equal(failureLines(output).length, errorLines.length);
});

test("a very long error line is read in a time that grows with its length, not its square", () => {
	// Each took about 45 seconds at this length before #1173 (the address pattern, the e-mail one, a line about the
	// subdomain); each now takes milliseconds. The bound is a thousand times that. The rules of a shown line are timed on
	// the whole line too (hideSubdomain), though failureLines now gives them a line cut to 2,000 characters (#1218).
	const length = 200_000;
	for (const line of ["a".repeat(length), `${"a".repeat(length)}@`, `subdomain ${"a".repeat(length)}_`, "a.".repeat(length / 2), `${"a".repeat(length)}.workers`]) {
		const started = Date.now();
		const [shown] = failureLines(`✘ [ERROR] ${line}`);
		assert.ok(hideSubdomain(`✘ [ERROR] ${line}`).length > length / 2);
		assert.ok(Date.now() - started < 5000, `${line.slice(0, 20)}… took ${Date.now() - started} ms`);
		assert.ok(shown.endsWith(" …") && shown.length <= 2002, shown.slice(0, 40));
	}
});

// #1200's security read: what the first version of #1173's filter showed that the filter before it hid, and where it
// could fail open or take time with the square of the output. Made-up names only.
test("an e-mail address is hidden whole, before a subdomain or an account's name inside it", () => {
	const learned = ["  https://pi2-relay-production.zqmade.workers.dev", "👋 You are logged in with an Account API Token, associated with the account zqcorp."];
	assert.deepEqual(
		failureLines(
			[
				...learned,
				"✘ [ERROR] Token of zqmade@example.com cannot deploy [code: 10000]",
				"✘ [ERROR] Send it to me@zqmade.example [code: 10000]",
				"✘ [ERROR] Write to owner@zqcorp.com [code: 10000]",
				"✘ [ERROR] Your subdomain: owner@zqcorp.com",
			].join("\n"),
		),
		["✘ [ERROR] Token of <e-mail> cannot deploy [code: 10000]", "✘ [ERROR] Send it to <e-mail> [code: 10000]", "✘ [ERROR] Write to <e-mail> [code: 10000]", "✘ [ERROR] Your subdomain: <e-mail>"],
	);
	// Cloudflare's default name for an account, "<e-mail>'s Account", with a subdomain that is the address's first part.
	const shown = failureLines(
		[
			"  https://pi2-relay-production.zqmail.workers.dev",
			"👋 You are logged in with an Account API Token, associated with the account zqmail@zqmail.example's Account.",
			"✘ [ERROR] zqmail@zqmail.example's Account may not deploy [code: 10000]",
			"✘ [ERROR] Ask zqmail@zqmail.example [code: 10000]",
		].join("\n"),
	);
	assert.deepEqual(shown, ["✘ [ERROR] <account> may not deploy [code: 10000]", "✘ [ERROR] Ask <e-mail> [code: 10000]"]);
});

test("an e-mail address at a domain written with combining marks is hidden, as before #1173", () => {
	assert.deepEqual(failureLines("✘ [ERROR] owner@मेल.भारत and owner@ทีโอที.ไทย [code: 1]"), ["✘ [ERROR] <e-mail> and <e-mail> [code: 1]"]);
});

test("an address followed by `_` is hidden, as before #1173", () => {
	assert.deepEqual(failureLines("✘ [ERROR] zq-madeup.workers.dev_x and See _https://zq-madeup.workers.dev_ [code: 1]"), [
		"✘ [ERROR] <subdomain>.workers.dev_x and See _https://<subdomain>.workers.dev_ [code: 1]",
	]);
});

test("a name too long for any pattern is hidden, the error lines and the status kept", () => {
	// One word longer than ACCOUNT_LIMIT, which a shown line can hold; one no shown line can hold (#1218); many words.
	const word = `Zq${"x".repeat(1_000)}`;
	const huge = `Zq${"z".repeat(40_000)}`;
	const words = Array.from({ length: 200 }, (_, i) => `Zq${i}`).join(" ");
	const label = `zq${"y".repeat(40_000)}`;
	const output = [
		`👋 You are logged in with an Account API Token, associated with the account ${word}.`,
		"┌─┬─┐",
		"│ Account Name │ Account ID │",
		`│ ${words} │ 0123 │`,
		`│ ${huge} │ 4567 │`,
		"└─┴─┘",
		`https://${label}.workers.dev`,
		`✘ [ERROR] ${word} may not deploy [code: 10000]`,
		`✘ [ERROR] ${words} may not deploy [code: 10000]`,
		`✘ [ERROR] ${huge} may not deploy [code: 10000]`,
		`✘ [ERROR] At https://${label}.workers.dev [code: 10000]`,
	].join("\n");
	const report = deployReport("production", { status: 7, stdout: output, stderr: "" });
	assert.equal(report.status, 7);
	assert.deepEqual(report.stderr.split("\n").slice(0, 4), [
		"deploy: wrangler: ✘ [ERROR] <account> may not deploy [code: 10000]",
		// More than ACCOUNT_LIMIT characters: the rest of the line goes with it.
		"deploy: wrangler: ✘ [ERROR] <account>",
		// Longer than a shown line: cut where the word starts.
		"deploy: wrangler: ✘ [ERROR] …",
		// An address is hidden on the whole line, before it is cut.
		"deploy: wrangler: ✘ [ERROR] At https://<subdomain>.workers.dev [code: 10000]",
	]);
	assert.match(report.stderr, /Wrangler failed \(exit 7\)/);
	for (const name of ["xxxxxxxx", "yyyyyyyy", "zzzzzzzz", "Zq199", "Zq0 "]) assert.equal(report.stderr.includes(name), false, name);
});

test("a shown line is cut to 2,000 characters at a space; a name or a quote the cut leaves open is hidden to it (#1218)", () => {
	const pad = "a ".repeat(990);
	const learned = "👋 You are logged in with an Account API Token, associated with the account Zq Madeup Account.";
	// "Zq Madeup" ends just before the 2,000th character, and "Account" is cut off: what is kept of the name is hidden.
	assert.deepEqual(failureLines(`${learned}\n✘ [ERROR] ${pad}Zq Madeup Account may not deploy [code: 1]`), [`✘ [ERROR] ${pad}<account> …`]);
	// A quote on a line about the subdomain that the cut leaves open hides its words to the cut, as its pair would have.
	const [quoted] = failureLines(`✘ [ERROR] Could not register "${"zq ".repeat(1_000)}" as your subdomain [code: 1]`);
	assert.equal(/\bzq\b/.test(quoted), false, quoted.slice(0, 80));
	assert.match(quoted, /^✘ \[ERROR\] Could not register "<subdomain> <subdomain> .*<subdomain>"? …$/);
	// A line of 2,000 characters is shown whole.
	const whole = `✘ [ERROR] ${"a".repeat(1_990)}`;
	assert.deepEqual(failureLines(whole), [whole]);
	// One that hiding its quoted words makes longer is cut again once they are hidden (#1218's security read), cut first
	// or not.
	for (const count of [900, 1_500]) {
		const [long] = failureLines(`✘ [ERROR] Could not register "${"a ".repeat(count)}" as your subdomain [code: 1]`);
		assert.ok(long.length <= 2_002 && long.endsWith("<subdomain> …"), `${count}: ${long.length}`);
	}
});

test("a long line takes memory with what is shown of it, not with its length (#1218)", () => {
	// Each took from 0.5 to 2.4 GB at 30 MB before #1218 (a shown line read word by word, an account's name learned word
	// by word, whoami's table split at every `│`); each now runs in a heap of 256 MB, a fixed bound and not a time.
	const learned = "👋 You are logged in with an Account API Token, associated with the account Zq Madeup Account.\n";
	const outputs = {
		error: `${JSON.stringify(`${learned}✘ [ERROR] `)} + "a.".repeat(15_000_000) + " [code: 1]"`,
		words: `${JSON.stringify(`${learned}✘ [ERROR] `)} + "Zq ".repeat(10_000_000) + "[code: 1]"`,
		name: `"associated with the account " + "Zq ".repeat(10_000_000) + ".\\n✘ [ERROR] Zq [code: 1]"`,
		table: `"│ Account Name │ Account ID │\\n" + "│".repeat(30_000_000) + "\\n└\\n✘ [ERROR] Zq [code: 1]"`,
	};
	for (const [what, output] of Object.entries(outputs)) {
		const script = `
			import { failureLines } from ${JSON.stringify(join(relay, "scripts/deploy-output.mjs"))};
			const lines = failureLines(${output});
			process.stdout.write(JSON.stringify(lines.map((line) => line.length)));
		`;
		const run = spawnSync(process.execPath, ["--max-old-space-size=256", "--input-type=module", "-e", script], { encoding: "utf8" });
		assert.equal(run.status, 0, `${what}: ${run.stderr.slice(0, 300)}`);
		const lengths = JSON.parse(run.stdout);
		assert.equal(lengths.length, 1, what);
		assert.ok(lengths[0] <= 2_100, `${what}: ${lengths[0]}`);
	}
});

test("if the filter fails anyway, deploy.mjs prints a fixed line, nothing of the output, and Wrangler's status", () => {
	const failing = () => {
		throw new Error("Invalid regular expression: /zq-madeup-sub/");
	};
	for (const [status, shownStatus] of [[7, 7], [null, 1], [0, 0]]) {
		const report = reportSafely("production", { status, stdout: "https://zq-madeup-sub.workers.dev", stderr: "" }, failing);
		assert.equal(report.status, shownStatus);
		assert.equal(report.stdout, "");
		assert.match(report.stderr, /could not be filtered, so none of it is shown/);
		assert.equal(report.stderr.includes("zq"), false);
		assert.equal(report.stderr.split("\n").length, 2);
	}
	assert.deepEqual(reportSafely("production", { status: 1, stdout: failed, stderr: "" }), deployReport("production", { status: 1, stdout: failed, stderr: "" }));
});

test("what is learned is read in a time that grows with the output, however many names it holds", () => {
	// Each took from 3 to 25 seconds in #1200's first version (a pattern scanning to the end of a line from every
	// occurrence; a pattern built for each name on each error line); each now takes milliseconds. The patterns' lines are
	// ten times as long as they were in #1200 (#1218): the first version's `Membership roles in "(.+)":` took 0.8 seconds
	// at #1200's length, under the bound, and about 80 at this one.
	const many = 4000;
	const errors = Array.from({ length: many }, (_, i) => `✘ [ERROR] zq${i} and Zq Account ${i} [code: 1]`);
	const outputs = {
		membership: `🎢 ${'Membership roles in "'.repeat(100_000)}`,
		pages: `If you are targeting it (${'the account in use is "'.repeat(80_000)}`,
		account: `associated with the account ${"associated with the account \r".repeat(70_000)}`,
		list: `\`${"`: `".repeat(500_000)}\``,
		subdomains: [...Array.from({ length: many }, (_, i) => `https://zq${i}.workers.dev`), ...errors].join("\n"),
		accounts: ["│ Account Name │ Account ID │", ...Array.from({ length: many }, (_, i) => `│ Zq Account ${i} │ 0123 │`), "└─┘", ...errors].join("\n"),
	};
	for (const [what, output] of Object.entries(outputs)) {
		const started = Date.now();
		const lines = failureLines(`${output}\n✘ [ERROR] zq [code: 1]`);
		assert.ok(Date.now() - started < 5000, `${what} took ${Date.now() - started} ms`);
		assert.equal(lines.length, what === "subdomains" || what === "accounts" ? many + 1 : 1);
	}
	assert.equal(failureLines(outputs.subdomains).join("\n").includes("zq1 "), false);
	assert.equal(failureLines(outputs.accounts).join("\n").includes("Zq Account 1 "), false);
});

test("on a line about the subdomain, every quoted word is hidden but a permission's name, whole (#1218)", () => {
	assert.deepEqual(
		failureLines(
			[
				'✘ [ERROR] "Zq Madeup Account" cannot change the subdomain.',
				"✘ [ERROR] The token lacks 'Workers Zq: Edit' or 'Workers Scripts' for the subdomain.",
				"✘ [ERROR] The token lacks 'Workers Scripts: Edit' for the subdomain.",
				'✘ [ERROR] Could not register "zq-madeup " as your subdomain.',
				'✘ [ERROR] Could not register "zq-madeup." as your subdomain.',
				'✘ [ERROR] Could not register the subdomain: "zq-madeup is taken".',
				'✘ [ERROR] Could not register "ZQ-MADEUP" or "taken" as your subdomain.',
				"✘ [ERROR] Set `workers_dev` to `true` to use the subdomain.",
				"✘ [ERROR] The subdomain zq-madeup's owner is not you.",
			].join("\n"),
		),
		[
			'✘ [ERROR] "<subdomain> <subdomain> <subdomain>" cannot change the subdomain.',
			"✘ [ERROR] The token lacks '<subdomain> <subdomain>: <subdomain>' or '<subdomain> <subdomain>' for the subdomain.",
			"✘ [ERROR] The token lacks 'Workers Scripts: Edit' for the subdomain.",
			'✘ [ERROR] Could not register "<subdomain> " as your subdomain.',
			'✘ [ERROR] Could not register "<subdomain>." as your subdomain.',
			'✘ [ERROR] Could not register the subdomain: "<subdomain> <subdomain> <subdomain>".',
			'✘ [ERROR] Could not register "<subdomain>" or "<subdomain>" as your subdomain.',
			"✘ [ERROR] Set `<subdomain>` to `<subdomain>` to use the subdomain.",
			"✘ [ERROR] The subdomain <subdomain>'s owner is not you.",
		],
	);
});

test("a subdomain seen only in an address broken inside its label is learned for the other lines", () => {
	assert.deepEqual(failureLines("Deployed at https://pi2-relay-production.zq-made\n  up-sub.workers.dev\n✘ [ERROR] zq-madeup-sub is gone [code: 1]"), ["✘ [ERROR] <subdomain> is gone [code: 1]"]);
	// Broken where a sentence could end, it is hidden there, and not learned: "failed" stays elsewhere.
	assert.deepEqual(failureLines("✘ [ERROR] It failed.\nworkers.dev is off\n✘ [ERROR] It failed again [code: 1]"), ["✘ [ERROR] It <subdomain>.", "✘ [ERROR] It failed again [code: 1]"]);
});

// The filter as it was before #1173 (68d5af22), kept here to hold the new one to: on each line of the table below it
// may hide more, never less. A permission's name and a package's version, which #1173 shows on purpose, are tested
// above, not here.
const OLD_DOT = "[.\u3002\uff0e\uff61]";
const OLD_ADDRESS = new RegExp(`[a-z0-9_-]+((?:${OLD_DOT}fed)?${OLD_DOT}workers${OLD_DOT}dev)(?![a-z0-9-])`, "gi");
function oldFailureLines(output) {
	return output
		.replace(/\u001b\[[0-9;]*m/g, "")
		.split("\n")
		.filter((line) => /\[ERROR\]|\[code: \d+\]/.test(line))
		.map((line) => {
			const hidden = line.trim().replace(OLD_ADDRESS, "<subdomain>$1");
			const quoted = /subdomain/i.test(hidden) ? hidden.replace(/(["'`])([^"'`\n]*)\1/g, (all, mark, inside) => (/^workers\.dev$/i.test(inside) ? all : `${mark}<subdomain>${mark}`)) : hidden;
			return quoted.replace(/[^\s@<>()"'`]+@[^\s@<>()"'`]+/g, "<e-mail>");
		});
}

/** How many times each word of `lines` shows, but for what a rule put there. */
function shownWords(lines) {
	const counts = new Map();
	for (const word of lines.join("\n").replace(/<(?:e-mail|account|subdomain)>/g, " ").match(/[\p{L}\p{M}\p{N}]+/gu) ?? []) counts.set(word, (counts.get(word) ?? 0) + 1);
	return counts;
}

test("the filter never shows a word that the filter before #1173 hid", () => {
	const table = [
		failed,
		succeeded,
		'✘ [ERROR] Could not automatically register "zq-madeup" as your workers.dev subdomain.',
		"✘ [ERROR] Could not register 'zq-madeup' or `zq-other` as your `workers.dev` subdomain.",
		'✘ [ERROR] Could not register "zq-madeup ", "zq-madeup.", "zq-madeup is taken", "taken" as your subdomain.',
		"✘ [ERROR] Set `workers_dev` to `true` to use the subdomain.",
		"✘ [ERROR] https://pi2-relay-production.zq_madeup.workers.dev did not answer.",
		"✘ [ERROR] https://pi2-relay-production.zq-madeup\u3002workers\u3002dev did not answer.",
		"✘ [ERROR] zq-madeup.workers.dev_x and See _https://zq-madeup.workers.dev_ [code: 1]",
		"✘ [ERROR] https://zq-madeup.fed.workers.dev [code: 1]",
		"✘ [ERROR] Token of someone@example.invalid, owner@localhost, owner@zq_host, owner@192.0.2.1, zq@latest [code: 1]",
		"✘ [ERROR] owner@मेल.भारत and owner@ทีโอที.ไทย and owner@bücher.example [code: 1]",
		'✘ [ERROR] "zq" for subdomain-owner@example.com [code: 1]',
		"✘ [ERROR] https://me@zq-madeup.workers.dev and me@pi2.zq-madeup.workers.dev [code: 1]",
		"✘ [ERROR] x@y[ERROR] and a@b@c [code: 1]",
		["  https://pi2-relay-production.zqmade.workers.dev", "associated with the account zqcorp.", "✘ [ERROR] zqmade@example.com, me@zqmade.example, owner@zqcorp.com [code: 1]", "✘ [ERROR] Your subdomain: owner@zqcorp.com"].join("\n"),
		["associated with the account zqmail@zqmail.example's Account.", "✘ [ERROR] zqmail@zqmail.example's Account may not deploy [code: 10000]"].join("\n"),
		"✘ [ERROR] At https://pi2-relay-production.zq-made\n  up-sub.workers.dev [code: 1]",
		"✘ [ERROR] At owner@zq.\nworkers.dev [code: 1]",
		"✘ [ERROR] A request to the Cloudflare API (/accounts/0123/workers/subdomains/zq-madeup) failed.",
		"✘ [ERROR] The subdomain zq-madeup is taken [code: 10031]",
		"✘ [ERROR] \"\" '' `` [code: 2]",
		// #1218: hiding an account's name took away the apostrophe the old filter paired with "isn't"; a title-case name in
		// quotes; an address written as a version; a quote a cut line leaves open.
		["associated with the account owner@example.com's Account.", "✘ [ERROR] owner@example.com's Account zq-madeup isn't a valid subdomain [code: 1]"].join("\n"),
		"✘ [ERROR] owner@example.com's Account zq-madeup isn't a valid subdomain [code: 1]",
		["associated with the account Zq Madeup Account.", "✘ [ERROR] Zq Madeup Account's zq-madeup isn't a valid subdomain [code: 1]"].join("\n"),
		'✘ [ERROR] "Zq Madeup Account" cannot change the subdomain [code: 1]',
		"✘ [ERROR] Token of owner@1.2.3, owner@1.2.3-mail.example.com and wrangler@1.2.3-mail.example.com [code: 1]",
		"✘ [ERROR] wrangler@1.2.3-owner@example.com, wrangler@1.2.3-owner.name@example.com, @cloudflare/x@1.2.3-owner@example.com [code: 1]",
		"✘ [ERROR] wrangler@4.166.0@example.com, wrangler@4.0.0-rc.1@example.com, wrangler@4.166.0.@example.com [code: 1]",
		"✘ [ERROR] wrangler@4.166.0-zqsecret, @cloudflare/zqcorp@1.2.3, @cloudflare/owner.example.com@1.2.3 [code: 1]",
		`✘ [ERROR] Could not register "${"zq ".repeat(1_000)}" as your subdomain [code: 1]`,
	];
	for (const output of table) {
		const before = oldFailureLines(output);
		const now = failureLines(output);
		assert.equal(now.length, before.length, output);
		const hidden = shownWords(before);
		for (const [word, count] of shownWords(now)) assert.ok(count <= (hidden.get(word) ?? 0), `${JSON.stringify(word)} shows in ${JSON.stringify(now)}, not in ${JSON.stringify(before)}`);
	}
});

test("a deploy that succeeds says so if reading Wrangler's output failed; one that fails, why", () => {
	const ok = deployReport("production", { status: 0, stdout: succeeded, stderr: "" });
	assert.equal(ok.status, 0);
	assert.match(ok.stdout, /deploy: deployed: production, version 0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/);
	assert.equal(ok.stderr, "");
	const overflowed = deployReport("production", { status: 0, stdout: "Uploaded pi2-relay-production", stderr: "", error: new Error("spawnSync wrangler ENOBUFS") });
	assert.equal(overflowed.status, 0);
	assert.match(overflowed.stdout, /version \(Wrangler named none\)/);
	assert.match(overflowed.stderr, /Wrangler exited 0, but reading its output failed \(spawnSync wrangler ENOBUFS\)/);
	const killed = deployReport("production", { status: null, signal: "SIGTERM", stdout: failed, stderr: "", error: new Error("spawnSync wrangler ENOBUFS") });
	assert.equal(killed.status, 1);
	assert.match(killed.stderr, /deploy: wrangler: Authentication error \[code: 10000\]/);
	assert.match(killed.stderr, /Wrangler failed \(spawnSync wrangler ENOBUFS\)/);
	assert.equal(deployReport("development", { status: 7, stdout: "", stderr: "" }).status, 7);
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
console.error("✘ [ERROR] Zq Madeup Account may not deploy to zq-madeup-sub [code: 10000]");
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
	assert.match(run.output, /deploy: wrangler: ✘ \[ERROR\] <account> may not deploy to <subdomain> \[code: 10000\]/);
	assert.match(run.output, /Wrangler failed \(exit 1\)/);
	showsNothingOfTheAccount(run.output);
	const killed = standInDeploy("signal");
	assert.equal(killed.status, 1, killed.output);
	showsNothingOfTheAccount(killed.output);
});
