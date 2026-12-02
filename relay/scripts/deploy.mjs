// Deploys the relay to one of its two deployments (wrangler.jsonc, docs/relay.md "Deploying"), or, with --dry-run,
// builds it as that deploy would and uploads nothing. The one way the relay is deployed: .github/workflows/relay.yml
// runs it once the owner approves, and the owner runs it by hand otherwise.
//
//   node scripts/deploy.mjs development|production [--dry-run]
//
// Before anything is built it checks what the deployment would be, as Wrangler reads wrangler.jsonc, against what it
// may be: logs, traces, Issues, Logpush and tail consumers off; no preview or version addresses; no build command;
// the three Durable Objects and the settings' variables as its only bindings, and no secret among them; the
// migrations and the compatibility date and flags exactly as listed below; no source maps uploaded; every other key
// Wrangler knows absent, or as Wrangler leaves it when it is not written (nothing, an empty list or an empty object, and
// for the four it fills in itself, JSX's factory and fragment, Python's modules and `dev`, its own value); no
// workers.dev address in wrangler.jsonc's top level, which an environment that leaves `workers_dev` out would take; for
// production, one of its two shapes (#1162): on a domain, one custom domain and no other route with no workers.dev
// address (a public app's, behind the zone's rate limit), or on workers.dev, its workers.dev address and no route (a
// relay for the owner alone, with no rule at Cloudflare's edge; docs/relay.md, "A relay for yourself alone"); and App
// Attest's production environment, for pi² for iPhone's bundle id, with the categories of TestFlight and App Store
// builds alone (PRODUCTION_ATTEST).
// Anything else refuses, a dry run included, so CI fails a pull request that changes one.
//
// Then it runs `wrangler deploy` as scripts/isolated.mjs runs a tool: a throwaway home folder, Wrangler's usage events
// off, `--config` named, and `--env-file` naming an empty file, so that Wrangler reads no `.env` file of relay/ (one
// could set CLOUDFLARE_API_BASE_URL and send the token elsewhere). It passes the Cloudflare token and account id on
// (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID), and nothing else of the caller's environment but PATH. A dry run
// passes neither. A real deploy does not echo Wrangler's output, which can name the account's workers.dev subdomain, its
// e-mail address and its accounts in the workflow's public log: it says the version deployed (and, if reading
// Wrangler's output failed though Wrangler exited 0, why), or Wrangler's error lines with the subdomain, the accounts'
// names and e-mail addresses hidden (deploy-output.mjs). A dry run, which reaches no account, shows Wrangler's output whole.
// scripts/test-deploy.mjs tests the refusals, what a deploy shows, and the `.env` file left unread.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reportSafely } from "./deploy-output.mjs";

const relay = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let home;
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const names = args.filter((arg) => arg !== "--dry-run");
const deployment = names[0];
if (names.length !== 1 || (deployment !== "development" && deployment !== "production")) {
	fail("usage: node scripts/deploy.mjs development|production [--dry-run]");
}

// The variables a deployment may have: the settings that are not secret (README.md, "Settings"). The secrets
// (APP_ATTEST_TEAM_ID, ADDRESS_KEY, and the push key's) are never in wrangler.jsonc, which is public.
const VARIABLES = ["APP_ATTEST_BUNDLE_ID", "APP_ATTEST_ENVIRONMENTS", "APP_ATTEST_CATEGORIES", "MIN_BUILD_MAC", "MIN_BUILD_DEVICE"];
const OBJECTS = [
	{ name: "PAIRINGS", class_name: "Pairing" },
	{ name: "ATTEST_KEYS", class_name: "AttestKey" },
	{ name: "ADDRESSES", class_name: "Address" },
];
// The Durable Objects' migrations, whole. A deploy applies whatever wrangler.jsonc lists, and both relays are on one
// account with one token: a class transferred from the other relay, deleted (every pairing with it) or renamed, or a
// new tag, would act on stored pairings. So any change refuses until this list is changed too, in the same reviewed
// pull request as the migration (docs/relay.md, "What the workflow does").
const MIGRATIONS = [{ tag: "v1", new_sqlite_classes: ["Pairing", "AttestKey", "Address"] }];
// The runtime: Node's modules off, and the date wrangler.jsonc names. A later date or another flag is changed here too.
const COMPATIBILITY = { date: "2026-11-01", flags: ["no_nodejs_compat", "no_nodejs_compat_v2"] };
// What the production relay takes of App Attest (README.md, "Settings"): pi² for iPhone's bundle id alone (#1140), the
// app target's in iphone/pi2.xcodeproj, which test-deploy.mjs holds it to, so that no other app of the team can join;
// its production environment alone, never the development one, which any development-signed build attests in; and
// Apple's categories of TestFlight and App Store builds (2 and 4), and `none` for an iOS that gives none. Changed here
// in the same pull request as wrangler.jsonc.
const PRODUCTION_ATTEST = { APP_ATTEST_BUNDLE_ID: "dev.pi2.ios", APP_ATTEST_ENVIRONMENTS: "production", APP_ATTEST_CATEGORIES: "2,4,none" };
// What Wrangler's resolved configuration may hold that is not empty. Anything else (a binding of any other kind,
// assets, `unsafe`, a key a later Wrangler adds) refuses, so that nothing reaches a deployment unchecked.
const ALLOWED = new Set([
	// Wrangler's own bookkeeping.
	"configPath",
	"userConfigPath",
	"topLevelName",
	"definedEnvironments",
	"targetEnvironment",
	// What wrangler.jsonc says, each checked below.
	"name",
	"main",
	"compatibility_date",
	"compatibility_flags",
	"send_metrics",
	"dependencies_instrumentation",
	"keep_vars",
	"observability",
	"logpush",
	"upload_source_maps",
	"workers_dev",
	"preview_urls",
	"routes",
	"build",
	"vars",
	"durable_objects",
	"migrations",
]);
// Keys the relay does not use that Wrangler 4.166 fills in itself when wrangler.jsonc leaves them out, held to exactly
// that (#1218), so that writing one refuses as any other unused key does: JSX's factory and fragment, which would change
// how the bundle is built; a Python Worker's modules; and `wrangler dev`'s settings (its address and port, its protocols,
// containers), which no deploy reads but which would change what `npm run dev` listens on. A later Wrangler that
// fills them in otherwise refuses until this is changed, in the pull request that updates it.
const WRANGLER_DEFAULTS = {
	jsx_factory: "React.createElement",
	jsx_fragment: "React.Fragment",
	python_modules: { exclude: ["**/*.pyc"] },
	dev: { ip: "localhost", local_protocol: "http", upstream_protocol: "http", enable_containers: true, generate_types: false },
};

home = mkdtempSync(join(tmpdir(), "pi2-relay-deploy-"));
for (const folder of ["config", "cache", "data", "logs"]) mkdirSync(join(home, folder));
const noEnvFile = join(home, "empty.env");
writeFileSync(noEnvFile, "");
const env = {
	PATH: process.env.PATH ?? "",
	HOME: home,
	XDG_CONFIG_HOME: join(home, "config"),
	XDG_CACHE_HOME: join(home, "cache"),
	XDG_DATA_HOME: join(home, "data"),
	WRANGLER_SEND_METRICS: "false",
	WRANGLER_LOG_PATH: join(home, "logs"),
};

let status = 1;
try {
	const { top, config } = readConfig();
	const { refuse, shape } = check(top, config);
	for (const problem of refuse) process.stderr.write(`deploy: ${problem}\n`);
	if (refuse.length > 0) fail(`not ${dryRun ? "building" : "deploying"} the ${deployment} relay.`);
	if (shape !== null) process.stderr.write(`deploy: ${shape}\n`);
	const wrangler = ["deploy", "--config", "wrangler.jsonc", "--env", deployment, "--env-file", noEnvFile];
	if (dryRun) {
		wrangler.push("--dry-run", "--outdir", join(home, "out"));
	} else {
		for (const name of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]) {
			const value = process.env[name];
			if (value === undefined || value === "") fail(`${name} is not set: the deploy needs the token and the account id of the relay's Cloudflare account.`);
			env[name] = value;
		}
	}
	if (dryRun) {
		status = spawnSync(join(relay, "node_modules/.bin/wrangler"), wrangler, { cwd: relay, env, stdio: "inherit" }).status ?? 1;
	} else {
		// Nothing read from a terminal, so Wrangler asks nothing (it would offer to register a subdomain), and nothing of
		// its output shown but the version or its errors (deploy-output.mjs).
		const run = spawnSync(join(relay, "node_modules/.bin/wrangler"), wrangler, {
			cwd: relay,
			env,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
		// If the filter fails, a fixed line and Wrangler's status, never its output or the error's message.
		const report = reportSafely(deployment, run);
		status = report.status;
		process.stdout.write(report.stdout);
		process.stderr.write(report.stderr);
	}
} finally {
	rmSync(home, { recursive: true, force: true });
}
process.exit(status);

/**
 * The deployment's configuration, as Wrangler resolves it, and wrangler.jsonc's top level, which an environment inherits
 * what it leaves out from, read in a child with the same isolated environment.
 */
function readConfig() {
	const script = `
		import { unstable_readConfig } from "wrangler";
		const top = unstable_readConfig({ config: "wrangler.jsonc" }, { hideWarnings: true });
		const config = unstable_readConfig({ config: "wrangler.jsonc", env: ${JSON.stringify(deployment)} });
		process.stdout.write(JSON.stringify({ top, config }));
	`;
	const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: relay, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
	if (run.status !== 0) fail("could not read wrangler.jsonc (has `npm ci` been run in relay/?)");
	return JSON.parse(run.stdout);
}

/**
 * Whether a resolved value is as Wrangler leaves a key wrangler.jsonc does not write: nothing, an empty list, or an
 * object of nothing but such values (`queues` is `{ producers: [], consumers: [] }`). Not `false` or `null`, which only
 * wrangler.jsonc can write, and which may mean something to Cloudflare in a block such as `unsafe`.
 */
function empty(value) {
	if (value === undefined) return true;
	if (Array.isArray(value)) return value.length === 0;
	if (value !== null && typeof value === "object") return Object.values(value).every(empty);
	return false;
}

function same(a, b) {
	return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * What would make this deployment other than docs/iphone.md 5.3 and docs/relay.md say it is; and, for production, which
 * of its two shapes it is in, in words.
 */
function check(top, config) {
	const refuse = [];
	// No address but the ones an environment names: one that left `workers_dev` out would take the top level's.
	if (top.workers_dev !== false) refuse.push("wrangler.jsonc's top level has a workers.dev address: it is `false` there, and each environment says its own");
	for (const [key, value] of Object.entries(config)) {
		const unused = Object.hasOwn(WRANGLER_DEFAULTS, key) ? !same(value, WRANGLER_DEFAULTS[key]) : !ALLOWED.has(key) && !empty(value);
		if (unused) refuse.push(`wrangler.jsonc sets \`${key}\`, which no deployment of the relay has`);
	}
	if (config.name !== `pi2-relay-${deployment}`) refuse.push(`the ${deployment} environment of wrangler.jsonc is missing, or has another name`);
	if (!same(config.observability, { enabled: false, logs: { enabled: false, invocation_logs: false }, traces: { enabled: false }, issues: { enabled: false } })) {
		refuse.push("logs, invocation logs, traces and Issues are not all off, exactly as wrangler.jsonc writes them");
	}
	if (config.logpush !== false) refuse.push("Logpush is not off");
	if (config.upload_source_maps !== false) refuse.push("source maps would be uploaded: `upload_source_maps` is not false");
	if (config.preview_urls !== false) refuse.push("preview and version addresses are not off");
	if (config.send_metrics !== false) refuse.push("Wrangler's usage events are not off");
	if (config.dependencies_instrumentation?.enabled !== false) refuse.push("Wrangler's report of the packages used is not off");
	if (config.keep_vars !== false) refuse.push("`keep_vars` is on: variables added in the dashboard would outlive a deploy");
	if (config.main !== join(relay, "src/index.ts")) refuse.push("the Worker's entry is not src/index.ts");
	if (!same(config.migrations, MIGRATIONS)) refuse.push("the Durable Objects' migrations are not the ones deploy.mjs expects: change MIGRATIONS there in the same pull request");
	if (config.compatibility_date !== COMPATIBILITY.date) refuse.push(`the compatibility date is not ${COMPATIBILITY.date}: change COMPATIBILITY in deploy.mjs in the same pull request`);
	if (!same(config.compatibility_flags, COMPATIBILITY.flags)) refuse.push("the compatibility flags are not exactly Node's modules off");
	// Wrangler runs a build command in a shell, which on a deploy would have the token in reach.
	if (Object.keys(config.build ?? {}).some((key) => key !== "watch_dir")) refuse.push("wrangler.jsonc has a build step, which a deploy would run beside the token");
	if (!same(config.durable_objects, { bindings: OBJECTS })) refuse.push("the Durable Objects are not exactly the relay's three");
	const unknown = Object.keys(config.vars ?? {}).filter((name) => !VARIABLES.includes(name));
	if (unknown.length > 0) refuse.push(`wrangler.jsonc has variables that are not the relay's settings, or are its secrets: ${unknown.join(", ")}`);
	const routes = config.routes ?? [];
	if (routes.some((route) => typeof route !== "object" || route.custom_domain !== true)) refuse.push("a route is not a custom domain");
	let shape = null;
	if (deployment === "production") {
		// Exactly one of two shapes (#1162), each written out in wrangler.jsonc, and no mixture.
		if (routes.length === 1 && config.workers_dev === false) {
			shape = "production is on its custom domain, behind the zone's rate limit (docs/relay.md, \"The production relay\")";
		} else if (routes.length === 0 && config.workers_dev === true) {
			shape =
				"production is on its workers.dev address, a relay for the owner alone: no rate limit at Cloudflare's edge, only the relay's own (docs/relay.md, \"A relay for yourself alone\")";
		} else if (routes.length > 1) {
			// One domain: the zone's rate limit and its Pseudo IPv4 setting are made for it (docs/relay.md), and a second, in
			// another zone or the same, would reach the relay round them.
			refuse.push("production has more than one route: on a domain, it has one custom domain, which the zone's rate limit covers");
		} else if (routes.length === 1) {
			refuse.push("production has a custom domain and a workers.dev address: the workers.dev address would reach the relay round the domain's rate limit; one or the other");
		} else {
			refuse.push("production has no address: neither one custom domain nor `workers_dev: true` (docs/relay.md, \"The production relay\")");
		}
		for (const [name, value] of Object.entries(PRODUCTION_ATTEST)) {
			if (config.vars?.[name] !== value) refuse.push(`production's ${name} is not "${value}": change PRODUCTION_ATTEST in deploy.mjs in the same pull request`);
		}
	} else if (routes.length > 0) {
		refuse.push("the development relay has a route: it lives at its workers.dev address");
	}
	return { refuse, shape };
}

function fail(message) {
	process.stderr.write(`deploy: ${message}\n`);
	if (home !== undefined) rmSync(home, { recursive: true, force: true });
	process.exit(1);
}
