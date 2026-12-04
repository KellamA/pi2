// What a test leaves when it is stopped part way (#1311): patience.ts's testKeychain and stand-in folders, and
// scripts/clean-test-leftovers on what a test killed outright left. Each run is a small program of the test's own that
// imports patience.ts as every engine test does, names test services with a stand-in for `security` that writes down
// each call and keeps its "items" in files, and makes its stand-in folders in a temporary folder of this test's own. No
// engine is started, and no Keychain is read or changed: `/usr/bin/security` is never run.

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PATIENT_MS, RECORDS, running, testKeychain, until } from "./patience.ts";

function step(name: string): void {
	console.log(`ok  ${name}`);
}

const work = mkdtempSync(join(tmpdir(), "pi2-leftovers-test-"));
/** Every run started, so that none outlives this test if a check fails or the test is stopped. */
const started = new Set<ChildProcess>();
process.on("exit", () => {
	for (const child of started) if (running(child)) child.kill("SIGKILL");
	rmSync(work, { recursive: true, force: true });
});
const security = join(work, "bin", "security");
const calls = join(work, "calls");
const items = join(work, "items");
mkdirSync(join(work, "bin"));
mkdirSync(items);
// Answers `delete-generic-password -s <service>` as security does, from items/<service>: how many items it holds,
// "locked", or "stuck" (it does not answer). Anything else it is asked fails. Every call is written down.
writeFileSync(
	security,
	`#!/bin/bash
printf '%s\\n' "$*" >>'${calls}'
[[ $# == 3 && $1 == delete-generic-password && $2 == -s ]] || exit 1
file='${items}'/"$3"
[[ -f $file ]] || exit 44
n=$(cat "$file")
[[ $n == locked ]] && exit 36
[[ $n == stuck ]] && exec sleep 600
((n > 0)) || exit 44
echo $((n - 1)) >"$file"
`,
);
chmodSync(security, 0o755);
// The script's stand-in for /bin/ps (which a sandbox may keep from running): whether the pid runs, by kill -0.
writeFileSync(join(work, "bin", "ps"), `#!/bin/bash
kill -0 "$2" 2>/dev/null || exit 1
printf '%5s\\n' "$2"
`);
chmodSync(join(work, "bin", "ps"), 0o755);
const script = join(import.meta.dirname, "..", "..", "scripts", "clean-test-leftovers");

// The run: names each service in argv with the stand-in (one call may take LEFTOVERS_LIMIT_MS), printing its record as
// it is straight after the first, before anything else of the helper runs; makes a stand-in app (and, with no
// PI2_AWAKE_PROGRAM, the awake stand-in at import), says it is ready, and waits. Or, as asked: ends at once; listens
// for SIGTERM itself; or ends with a synchronous call that lasts until the file `go` is made in its temporary folder.
const program = join(work, "run.ts");
writeFileSync(
	program,
	`import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RECORDS, standInApp, testKeychain } from ${JSON.stringify(join(import.meta.dirname, "patience.ts"))};
const [security, how, ...services] = process.argv.slice(2);
const limit = process.env.LEFTOVERS_LIMIT_MS === undefined ? undefined : Number(process.env.LEFTOVERS_LIMIT_MS);
for (const [i, service] of services.entries()) {
	testKeychain(service, security, limit);
	if (i > 0) continue;
	const folder = join(tmpdir(), RECORDS);
	const name = readdirSync(folder).find((name) => name.startsWith("run-" + process.pid + "-"));
	console.log("first: " + JSON.stringify(name === undefined ? null : readFileSync(join(folder, name), "utf8")));
}
standInApp();
if (how === "own") process.once("SIGTERM", () => { console.log("its own"); process.exit(3); });
console.log("ready");
// Written at once, unlike what goes to a pipe on a Mac, which the synchronous call below would hold back.
if (how === "sync") writeFileSync(join(tmpdir(), "ready"), "");
if (how === "sync") spawnSync("/bin/sh", ["-c", 'while [ ! -f "$1" ]; do sleep 0.05; done', "sh", join(tmpdir(), "go")]);
else if (how !== "end") setInterval(() => {}, 1 << 30);
`,
);

let runs = 0;
type Run = { child: ChildProcess; tmp: string; output: () => string; errors: () => string; closed: () => boolean };
/** Starts a run in a temporary folder of its own, and resolves once it is ready. */
async function start(how: "wait" | "end" | "own" | "sync", services: string[], extra: NodeJS.ProcessEnv = {}): Promise<Run> {
	const tmp = join(work, `tmp${++runs}`);
	mkdirSync(tmp);
	const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, ...extra };
	delete env.PI2_AWAKE_PROGRAM;
	const child = spawn(process.execPath, [program, security, how, ...services], { env, stdio: ["ignore", "pipe", "pipe"] });
	started.add(child);
	let output = "";
	let errors = "";
	let closed = false;
	child.stdout!.on("data", (chunk) => (output += chunk));
	child.stderr!.on("data", (chunk) => {
		errors += chunk;
		process.stderr.write(chunk);
	});
	child.on("close", () => (closed = true));
	const ready = () => (how === "sync" ? existsSync(join(tmp, "ready")) : output.includes("ready"));
	await until("the run to be ready", ready, { over: () => (running(child) ? undefined : "it ended") });
	return { child, tmp, output: () => output, errors: () => errors, closed: () => closed };
}
/** Resolves once the run has ended and all it printed is read; fails, rather than hang, if it never ends. */
const ended = (run: Run) => until("the run to end", () => run.closed(), { patience: PATIENT_MS });
/** The record as the run printed it straight after its first service was named. */
const first = (run: Run) => JSON.parse(run.output().split("\n").find((line) => line.startsWith("first: "))!.slice("first: ".length)) as string | null;
const records = (tmp: string) => (existsSync(join(tmp, RECORDS)) ? readdirSync(join(tmp, RECORDS)) : undefined);
const recordOf = (run: Run) => {
	const names = records(run.tmp)!;
	assert.equal(names.length, 1, "one record a run");
	assert.match(names[0]!, new RegExp(`^run-${run.child.pid}-[0-9a-f]+$`), "named with the run's pid");
	return readFileSync(join(run.tmp, RECORDS, names[0]!), "utf8").split("\n").filter((line) => line !== "");
};
const foldersOf = (lines: string[]) => lines.filter((line) => line.startsWith("folder ")).map((line) => line.slice("folder ".length));
const callsMade = () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter((line) => line !== "") : []);
const has = (service: string, count: number | "locked" | "stuck") => writeFileSync(join(items, service), String(count));
const left = (service: string) => readFileSync(join(items, service), "utf8").trim();
const service = (name: string) => `dev.pi2.credentials.test-leftovers-${name}-${process.pid}`;

// ---- Refused names ----
for (const name of [
	"dev.pi2.credentials",
	"dev.pi2.credentials.dev",
	"dev.pi2.credentials.test",
	"dev.pi2.credentials.test-",
	"dev.pi2.credentials.testing-1",
	"dev.pi2.credentials.test-a b",
	"dev.pi2.credentials.test-*",
	"dev.pi2.credentials.test-a\nservice dev.pi2.credentials",
	"xdev.pi2.credentials.test-1",
	"com.example.test-1",
	"",
]) {
	// With the stand-in, so that a name wrongly taken would reach it and never the real security at this test's exit.
	assert.throws(() => testKeychain(name, security), /Not a test Keychain service/, JSON.stringify(name));
}
// A name it takes is checked in the runs below, each in a temporary folder of its own: one taken here would be written
// in this test's record in the shared temporary folder, which a clean-up after a stop reads with the real security.
step("testKeychain refuses every name that is not dev.pi2.credentials.test-…, the person's own service first");

// ---- SIGTERM ----
{
	has(service("a"), 2);
	has(service("b"), 0);
	const run = await start("wait", [service("a"), service("b")]);
	assert.ok(first(run)?.split("\n").includes(`service ${service("a")}`), `the first service is in the record as soon as it is named: ${first(run)}`);
	const lines = recordOf(run);
	assert.deepEqual(lines.slice(0, 4), ["pi2 test record 1", `pid ${run.child.pid}`, `service ${service("a")}`, `service ${service("b")}`], "the services written down before anything could be made under them");
	const folders = foldersOf(lines);
	assert.equal(folders.length, 2, "the awake stand-in and the stand-in app");
	for (const folder of folders) {
		assert.ok(existsSync(folder), folder);
		assert.ok(folder.startsWith(join(run.tmp, "pi2-")), "in the run's temporary folder");
		assert.ok(folder.includes(`-${run.child.pid}-`), `named with the run's pid: ${folder}`);
	}
	assert.deepEqual(callsMade(), [], "nothing is removed while the run goes on");
	run.child.kill("SIGTERM");
	await ended(run);
	assert.equal(run.child.signalCode, null, "it ended itself");
	assert.equal(run.child.exitCode, 143, "with the status SIGTERM gives");
	assert.deepEqual(callsMade(), [...Array(3).fill(`delete-generic-password -s ${service("a")}`), `delete-generic-password -s ${service("b")}`], "each service's items removed by its exact name until none was left");
	assert.equal(left(service("a")), "0");
	for (const folder of folders) assert.ok(!existsSync(folder), `${folder} removed`);
	assert.equal(records(run.tmp), undefined, "the record gone, and its folder with it");
	assert.deepEqual(readdirSync(run.tmp), [], "the run's temporary folder left as it was found");
	step("a run stopped by SIGTERM removes its Keychain items, its stand-in folders and its record, and ends with 143");
}

// ---- SIGINT ----
{
	writeFileSync(calls, "");
	has(service("c"), 1);
	const run = await start("wait", [service("c")]);
	run.child.kill("SIGINT");
	await ended(run);
	assert.equal(run.child.exitCode, 130);
	assert.deepEqual(callsMade(), [`delete-generic-password -s ${service("c")}`, `delete-generic-password -s ${service("c")}`]);
	assert.deepEqual(readdirSync(run.tmp), []);
	step("a run stopped by SIGINT does the same, and ends with 130");
}

// ---- A test that listens for the signal itself ----
{
	writeFileSync(calls, "");
	has(service("d"), 1);
	const run = await start("own", [service("d")]);
	run.child.kill("SIGTERM");
	await ended(run);
	assert.ok(run.output().includes("its own"), "its own listener ran");
	assert.equal(run.child.exitCode, 3, "and ended it as it chose");
	assert.equal(left(service("d")), "0");
	assert.deepEqual(readdirSync(run.tmp), []);
	step("a test with a SIGTERM listener of its own ends as it chooses, and what it made is removed all the same");
}

// ---- An ordinary end ----
{
	writeFileSync(calls, "");
	has(service("e"), 1);
	const run = await start("end", [service("e")]);
	await ended(run);
	assert.equal(run.child.exitCode, 0);
	assert.equal(left(service("e")), "0");
	assert.deepEqual(readdirSync(run.tmp), []);
	step("a run that ends by itself removes the same");
}

// ---- security fails at the end: the record is kept, for the script ----
{
	writeFileSync(calls, "");
	has(service("f"), "locked");
	has(service("g"), 1);
	const run = await start("wait", [service("f"), service("g")]);
	const folders = foldersOf(recordOf(run));
	run.child.kill("SIGTERM");
	await ended(run);
	assert.equal(run.child.exitCode, 143);
	assert.deepEqual(recordOf(run), ["pi2 test record 1", `pid ${run.child.pid}`, `service ${service("f")}`], "the record names what is left, and only that");
	for (const folder of folders) assert.ok(!existsSync(folder), `${folder} removed`);
	has(service("f"), 1);
	const cleaned = spawnSync(script, [run.tmp], { env: { ...process.env, CLEAN_TEST_LEFTOVERS_TEST: work }, encoding: "utf8" });
	assert.equal(cleaned.status, 0, cleaned.stderr);
	assert.match(cleaned.stdout, new RegExp(`Removed 1 Keychain item\\(s\\) of ${service("f").replaceAll(".", "\\.")}`));
	assert.deepEqual(readdirSync(run.tmp), []);
	step("a removal security refuses keeps the record naming it alone, and clean-test-leftovers removes it later");
}

// ---- A security that does not answer: stopped at its limit, the record kept ----
{
	writeFileSync(calls, "");
	has(service("s"), "stuck");
	const run = await start("wait", [service("s")], { LEFTOVERS_LIMIT_MS: "500" });
	run.child.kill("SIGTERM");
	await ended(run);
	assert.equal(run.child.exitCode, 143);
	assert.deepEqual(recordOf(run), ["pi2 test record 1", `pid ${run.child.pid}`, `service ${service("s")}`], "the record names what is left");
	assert.match(run.errors(), /security did not answer within 0\.5 seconds/);
	assert.match(run.errors(), /Kept .*pi2-test-records.*which names what is left/);
	has(service("s"), 0);
	const cleaned = spawnSync(script, [run.tmp], { env: { ...process.env, CLEAN_TEST_LEFTOVERS_TEST: work }, encoding: "utf8" });
	assert.equal(cleaned.status, 0, cleaned.stderr);
	assert.deepEqual(readdirSync(run.tmp), []);
	step("a security that does not answer at the end is stopped at its limit, and the record kept says what is left");
}

// ---- A signal during the test's last synchronous call ----
{
	writeFileSync(calls, "");
	has(service("t"), 1);
	const run = await start("sync", [service("t")]);
	// The run is in, or about to make, a synchronous call that ends only once `go` is made, which is made only after the
	// signal is sent: the signal comes while it is held, whatever the timing.
	run.child.kill("SIGTERM");
	writeFileSync(join(run.tmp, "go"), "");
	await ended(run);
	assert.equal(run.child.exitCode, 143, "a run that was stopped does not end as a pass");
	assert.equal(left(service("t")), "0");
	assert.deepEqual(readdirSync(run.tmp).sort(), ["go", "ready"], "its record and folders gone");
	step("a SIGTERM that comes during the run's last synchronous call still ends it with 143, and removes what it made");
}

// ---- SIGKILL: what is left, and the script ----
{
	writeFileSync(calls, "");
	has(service("h"), 2);
	const run = await start("wait", [service("h")]);
	const lines = recordOf(run);
	const folders = foldersOf(lines);
	run.child.kill("SIGKILL");
	await ended(run);
	assert.deepEqual(callsMade(), [], "killed outright, the run removed nothing");
	assert.deepEqual(recordOf(run), lines, "and its record says what it left");
	for (const folder of folders) assert.ok(existsSync(folder));
	const cleaned = spawnSync(script, [run.tmp], { env: { ...process.env, CLEAN_TEST_LEFTOVERS_TEST: work }, encoding: "utf8" });
	assert.equal(cleaned.status, 0, cleaned.stderr);
	assert.deepEqual(callsMade(), Array(3).fill(`delete-generic-password -s ${service("h")}`));
	assert.equal(left(service("h")), "0");
	for (const folder of folders) {
		assert.ok(!existsSync(folder), `${folder} removed`);
		assert.ok(cleaned.stdout.includes(`Removed the folder ${folder}`));
	}
	assert.deepEqual(readdirSync(run.tmp), [], "the record and its folder gone too");
	step("a run killed outright leaves its record, and clean-test-leftovers removes exactly what it names");
}
