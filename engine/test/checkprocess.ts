import assert from "node:assert/strict";
import childProcess, { type ChildProcess, type SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { bindCommand, parseCommandSpec } from "../src/checks.ts";
import { commandCheckRunning, prepareCommandLaunch, runCommandCheck } from "../src/checkprocess.ts";

const command = "\n  . ./probe.sh\n";
const refusal = (why: string) => ({ ok: false, why });
const spawn = childProcess.spawn;
const kill = process.kill.bind(process);
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const gone = (pid: number) => assert.throws(() => kill(-pid, 0), { code: "ESRCH" });

function fixture(t: TestContext, names: string[] = []) {
	const home = realpathSync.native(mkdtempSync(join(process.env.PI2_SCRATCH ?? tmpdir(), "pi2-checkprocess-")));
	const folder = join(home, "team ' \n folder");
	const alias = join(home, "effective");
	mkdirSync(folder);
	symlinkSync(folder, alias);
	const dir = statSync(folder, { bigint: true });
	const revisions = new Map(names.map((name) => [name, "v1"]));
	const values = new Map<string, { revision: string; value: string | undefined }>(names.map((name) => [name, { revision: "v1", value: undefined }]));
	const live = { lead: "fixture", folder: alias, revisions };
	const spec = parseCommandSpec({ command, when: "changed", variables: names }, new Set(names));
	const binding = (dev = dir.dev) => bindCommand(spec, { lead: live.lead, directory: { realPath: folder, dev, ino: dir.ino }, variableRevisions: revisions }).handle;
	const handle = binding();
	const prepare = (prove: Parameters<typeof prepareCommandLaunch>[2] = () => live, bound = handle) => {
		const result = prepareCommandLaunch(bound, values, prove);
		assert(result.ok);
		return result.launch;
	};
	const children: ChildProcess[] = [];
	const runs: ReturnType<typeof runCommandCheck>[] = [];
	const invocations: SpawnOptions[] = [];
	let beforeSpawn = () => {};
	let badCwd = false;
	const spy = t.mock.method(childProcess, "spawn", (file: string, args: string[], options: SpawnOptions) => {
		// Never run a mutation with login options, an unrecognized command, inherited env or an outsider's cwd.
		assert.equal(file, "/bin/sh");
		assert.deepEqual(args, ["-c", command]);
		assert.equal(options.cwd, folder);
		assert(options.env && options.env !== process.env);
		assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
		beforeSpawn();
		invocations.push(options);
		const child = spawn(file, args, badCwd ? { ...options, cwd: join(home, "missing") } : options);
		children.push(child);
		return child;
	});
	syncBuiltinESMExports();
	t.after(async () => {
		await Promise.allSettled(runs);
		spy.mock.restore();
		syncBuiltinESMExports();
		try { for (const child of children) if (child.pid !== undefined) gone(child.pid); }
		finally { rmSync(home, { recursive: true, force: true }); }
	});
	const script = (source: string) => writeFileSync(join(folder, "probe.sh"), source);
	script("printf fresh; :\n");
	return { folder, alias, live, values, handle, prepare, binding, children, invocations, script,
		before: (fn: () => void) => { beforeSpawn = fn; }, denyCwd: () => { badCwd = true; },
		node(source: string, extra: Record<string, string> = {}) {
			writeFileSync(join(folder, "probe.cjs"), source);
			for (const [name, text] of Object.entries(extra)) writeFileSync(join(folder, name), text);
			script(`exec ${quote(process.execPath)} ./probe.cjs\n`);
		},
		run(launch = prepare(), signal = new AbortController().signal, bound = handle) {
			const result = runCommandCheck(bound, launch, signal);
			runs.push(result);
			return result;
		},
	};
}

function seed(t: TestContext, entries: Record<string, string>) {
	for (const [name, value] of Object.entries(entries)) {
		const previous = process.env[name];
		process.env[name] = value;
		t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
	}
}

test("launches the exact text in the bound folder, with a literal private env snapshot and no startup or stdin", async (t) => {
	const f = fixture(t, ["SET", "UNSET", "EMPTY"]);
	seed(t, { HOME: f.folder, SSH_AUTH_SOCK: "fixture", PI2_SCRATCH: f.folder, UNSET: "fixture", NODE_V8_COVERAGE: join(f.folder, "coverage"), BASH_ENV: "./startup.sh" });
	writeFileSync(join(f.folder, "startup.sh"), "printf unapproved\n");
	const literal = "'$HOME' $(printf not-code)\nπ=1";
	f.values.set("SET", { revision: "v1", value: literal });
	f.values.set("EMPTY", { revision: "v1", value: "" });
	f.values.set("OTHER", { revision: "v1", value: "unselected" });
	f.script('if read line; then exit 9; fi\nprintf "%s|%s|%s|%s" "$PWD" "$SET" "${UNSET-absent}" "${EMPTY-absent}"\n');
	let deferred = false;
	const launch = f.prepare(() => { queueMicrotask(() => { deferred = true; }); return f.live; });
	assert.deepEqual(Reflect.ownKeys(launch), []);
	f.values.set("SET", { revision: "v1", value: "later" });
	f.before(() => assert.equal(deferred, false, "proof and launch must be in the same turn"));
	assert.deepEqual(await f.run(launch), { ok: true, stdout: Buffer.from(`${f.folder}|${literal}|absent|`) });
	const [opts] = f.invocations;
	assert.equal(opts.detached, true);
	assert.equal(opts.shell, undefined);
	assert.deepEqual(opts.stdio, ["ignore", "pipe", "pipe"]);
	assert.deepEqual(Object.fromEntries(Object.entries(opts.env!).filter(([, value]) => value !== undefined)), {
		PATH: "/usr/bin:/bin:/usr/sbin:/sbin", SET: literal, EMPTY: "",
	});
	assert(Object.hasOwn(opts.env!, "NODE_V8_COVERAGE"));
});

for (const name of ["PATH", "BASH_ENV", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "BAD=KEY"]) test(`refuses launcher-changing or invalid selection ${name}`, (t) => {
	const f = fixture(t, [name]);
	f.values.set(name, { revision: "v1", value: "fixture" });
	assert.deepEqual(prepareCommandLaunch(f.handle, f.values, () => f.live), refusal("unavailable"));
});

test("preparation needs a matching revision even for unset, and rejects unrepresentable values", (t) => {
	const f = fixture(t, ["SET"]);
	const prepare = () => prepareCommandLaunch(f.handle, f.values, () => f.live);
	f.values.set("SET", { revision: "older", value: undefined });
	assert.deepEqual(prepare(), refusal("changed"));
	f.values.delete("SET");
	assert.deepEqual(prepare(), refusal("unavailable"));
	f.values.set("SET", { revision: "v1", value: "private\0value" });
	assert.deepEqual(prepare(), refusal("unavailable"));
});

for (const change of ["path", "inode", "device", "lead", "revision", "missing revision", "missing directory", "missing proof", "throw", "other binding"] as const) {
	test(`refuses ${change} at launch without spawning`, async (t) => {
		const f = fixture(t, ["UNSET"]);
		const prove = () => {
			if (change === "throw") throw new Error("private probe text");
			return change === "missing proof" ? undefined : f.live;
		};
		const bound = change === "device" ? f.binding(-1n + 2n ** 64n) : f.handle;
		const launch = f.prepare(prove, bound);
		if (change === "path") { renameSync(f.folder, f.folder + " moved"); f.live.folder = f.folder + " moved"; }
		if (change === "inode") { renameSync(f.folder, f.folder + " old"); mkdirSync(f.folder); f.script("printf replacement; :\n"); }
		if (change === "lead") f.live.lead = "new lead";
		if (change === "revision") f.live.revisions.set("UNSET", "v2");
		if (change === "missing revision") f.live.revisions.clear();
		if (change === "missing directory") rmSync(f.alias);
		const why = change.startsWith("missing") || change === "throw" || change === "other binding" ? "unavailable" : "changed";
		assert.deepEqual(await f.run(launch, undefined, change === "other binding" ? f.binding() : bound), refusal(why));
		assert.equal(f.invocations.length, 0);
	});
}

test("abort before or inside the final proof never launches", async (t) => {
	const f = fixture(t);
	let proofs = 0;
	assert.deepEqual(await f.run(f.prepare(() => { proofs++; return f.live; }), AbortSignal.abort("private")), refusal("interrupted"));
	assert.equal(proofs, 0);
	const abort = new AbortController();
	assert.deepEqual(await f.run(f.prepare(() => { abort.abort("private"); return f.live; }), abort.signal), refusal("interrupted"));
	assert.equal(f.invocations.length, 0);
});

for (const extra of [0, 1]) test(`combined raw byte limit: 65536 + ${extra}`, async (t) => {
	const f = fixture(t);
	f.node(`process.stdout.write(Buffer.alloc(32768, 255)); process.stderr.write(Buffer.alloc(${32768 + extra}, 253));`);
	assert.deepEqual(await f.run(), extra ? refusal("overflow") : { ok: true, stdout: Buffer.alloc(32768, 255) });
});

test("exit, synchronous spawn and asynchronous launch errors give only the fixed failure tag", async (t) => {
	const f = fixture(t);
	f.script("printf private-stdout; printf private-stderr >&2; exit 7\n");
	assert.deepEqual(await f.run(), refusal("failed"));
	f.before(() => { throw new Error("private synchronous spawn failure"); });
	assert.deepEqual(await f.run(), refusal("failed"));
	f.before(() => {});
	f.denyCwd();
	assert.deepEqual(await f.run(), refusal("failed"));
	assert.equal(commandCheckRunning(), false);
});

async function ready(child: ChildProcess) {
	assert(child.stdout);
	const [chunk] = await once(child.stdout, "data");
	assert.equal(String(chunk), "ready");
}

test("in-flight abort signals the whole group and refuses overlap through teardown, without replay", async (t) => {
	const f = fixture(t);
	f.node(`
		const { spawn } = require("node:child_process");
		process.on("SIGTERM", () => {});
		const member = spawn(process.execPath, ["member.cjs"], { stdio: ["ignore", "pipe", "ignore"] });
		member.stdout.once("data", () => process.stdout.write("ready"));
		member.on("exit", () => process.exit(0));
	`, { "member.cjs": `
		const { writeFileSync } = require("node:fs");
		process.on("SIGTERM", () => { writeFileSync("terminated", "yes"); process.exit(0); });
		setTimeout(() => process.exit(0), 4000);
		process.stdout.write("ready");
	` });
	// The child reaps its member before exiting; give TERM delivery a full turn regardless of Mac load.
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const abort = new AbortController();
	const launch = f.prepare();
	const running = f.run(launch, abort.signal);
	assert.equal(commandCheckRunning(), true);
	await ready(f.children[0]);
	abort.abort("private");
	const busy = f.prepare(() => { assert.fail("busy must refuse before proof"); });
	assert.equal(commandCheckRunning(), true);
	assert.deepEqual(await f.run(busy), refusal("running"));
	assert.deepEqual(await running, refusal("interrupted"));
	assert(existsSync(join(f.folder, "terminated")), "the descendant received TERM before the leader ended");
	gone(f.children[0].pid!);
	assert.equal(commandCheckRunning(), false);
	for (const spent of [launch, busy]) assert.deepEqual(await f.run(spent), refusal("unavailable"));
	f.script("printf fresh; :\n");
	assert.deepEqual(await f.run(), { ok: true, stdout: Buffer.from("fresh") });
});

test("the 60 second timer stops a stubborn group, with TERM then bounded KILL", async (t) => {
	const f = fixture(t);
	f.node('process.on("SIGTERM", () => {}); setTimeout(() => process.exit(0), 4000); process.stdout.write("ready");');
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const signals: (NodeJS.Signals | number | undefined)[] = [];
	t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
		assert.equal(pid, -f.children[0].pid!);
		if (signal !== 0) signals.push(signal);
		return kill(pid, signal);
	});
	const running = f.run();
	await ready(f.children[0]);
	t.mock.timers.tick(59_999);
	assert.deepEqual(signals, []);
	t.mock.timers.tick(1);
	assert.deepEqual(signals, ["SIGTERM"]);
	t.mock.timers.tick(149);
	assert.deepEqual(signals, ["SIGTERM"]);
	t.mock.timers.tick(1);
	assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
	await setImmediate();
	assert.deepEqual(await running, refusal("timeout"));
	gone(f.children[0].pid!);
	assert.equal(commandCheckRunning(), false);
});

test("closing the pipes is not proof of teardown; the backstop fails closed", async (t) => {
	const f = fixture(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	// Simulate the OS reporting members after close, without leaving any real member behind.
	const signals: (NodeJS.Signals | number | undefined)[] = [];
	let reportsMembers = true;
	t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
		assert.equal(pid, -f.children[0].pid!);
		if (signal !== 0) signals.push(signal);
		if (!reportsMembers) throw Object.assign(new Error("private fixture"), { code: "ESRCH" });
		return true;
	});
	let settled = false;
	const running = f.run().then((result) => { settled = true; return result; });
	try {
		await once(f.children[0], "close");
		await setImmediate();
		gone(f.children[0].pid!);
		assert.deepEqual(signals, ["SIGTERM"]);
		t.mock.timers.tick(150);
		assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
		t.mock.timers.tick(849);
		assert.equal(settled, false);
		assert.equal(commandCheckRunning(), true);
		t.mock.timers.tick(1);
		await setImmediate();
		assert.equal(settled, true);
	} finally { reportsMembers = false; }
	assert.deepEqual(await running, refusal("failed"));
	assert.equal(commandCheckRunning(), true);
	assert.deepEqual(await f.run(), refusal("running"));
});
