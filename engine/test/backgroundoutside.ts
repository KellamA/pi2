// What a background command started that left its process group (#1130): a stop ends it too, where it is proved the
// command's own by its run's marker or file, as `stopLeftOver` proves what an engine that died left behind
// (src/processes.ts `stopOutside`), and leaves everything else alone. A real engine on a throwaway data folder, driven
// over its socket with the demo model, with a three-second limit for a command that is waited for, as #1126's look had.

import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { aProject, EngineClient, exited, PATIENT_MS, running, standInApp, stop, testKeychain, until } from "./patience.ts";

if (process.platform !== "darwin") {
	// The look outside a command's group is made on macOS alone (docs/background.md): elsewhere a stop is as it was.
	console.log("SKIP: macOS only");
	process.exit(0);
}

const home = mkdtempSync(join(tmpdir(), "pi2-bgout-"));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi2-bgout-work-")));
const main = join(import.meta.dirname, "..", "src", "main.ts");
process.env.PI2_DEMO_TOKENS_PER_SECOND ??= "1000";
process.env.PI2_LOGIN_SHELL ??= "off";
process.env.PI2_APP_BUNDLE = standInApp();
const env = { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: testKeychain(`dev.pi2.credentials.test-background-outside-${process.pid}`), PI2_COMMAND_TIMEOUT_SECONDS: "3" };
const engineLog = join(home, "engine.log");
/** The grace between SIGTERM and SIGKILL in a stop, and a margin for a busy Mac. */
const AFTER_GRACE_MS = 3_000 + 2_000;

function step(name: string): void {
	console.log(`ok  ${name}`);
}

type Event = Record<string, any>;
class Client extends EngineClient {
	static async attach(engine: ChildProcess): Promise<Client> {
		const client = await Client.connect(engine, home);
		await client.until("first events", () => client.events.providers && client.events.background);
		return client;
	}
	items(id: number, kind: string): Event[] {
		return this.conversations.get(id)?.items.filter((item: Event) => item.kind === kind) ?? [];
	}
	running(): Event[] {
		return this.events.background?.commands ?? [];
	}
	#answered(id: number, count: number): Event | undefined {
		const conv = this.conversations.get(id);
		if (conv === undefined || conv.state.busy) return undefined;
		const results = conv.items.filter((item: Event) => item.kind === "tool");
		if (results.length < count) return undefined;
		const result = results[count - 1];
		const after = conv.items.slice(conv.items.indexOf(result) + 1);
		return after.some((item: Event) => item.kind === "assistant") ? result : undefined;
	}
	/** Sends a message the demo model answers with a tool call, and returns that call's result once the answer is in. */
	async tool(id: number, text: string): Promise<Event> {
		const count = this.items(id, "tool").length + 1;
		await this.call("submit", { id, text });
		return await this.until(`result of ${text}`, () => this.#answered(id, count));
	}
	background(id: number, args: Record<string, unknown>): Promise<Event> {
		return this.tool(id, `/tool background ${JSON.stringify(args)}`);
	}
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const LONG_SECONDS = (2 * PATIENT_MS) / 1000;
/** Every process this test notes down, so that none outlives it whatever fails. */
const noted: number[] = [];
const pidIn = async (file: string): Promise<number> => {
	await until(`${file} to be written`, () => existsSync(file) && readFileSync(file, "utf8").trim() !== "");
	const pid = Number(readFileSync(file, "utf8").trim());
	assert.ok(pid > 1, `${file}: ${pid}`);
	noted.push(pid);
	return pid;
};
let files = 0;
const pidFile = (what: string) => join(scratch, `${what}-${++files}.pid`);
const q = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
/** node, whose environment macOS lets another process read, writing its own pid to `file` and then waiting. */
const waiter = (file: string) => `require("fs").writeFileSync(${JSON.stringify(file)}, String(process.pid)); setTimeout(() => {}, ${LONG_SECONDS * 1000})`;
/**
 * A shell line that starts node, which starts `waiter(file)` with Node's `detached: true` (a session and group of its
 * own) and the environment `env` makes of its own, then exits: the shape #1107 and the issue saw. Node starts it with
 * every descriptor but the three closed, so it never has the run's file: only its environment can prove it.
 */
const detachedNode = (file: string, env = "process.env", args = "[]") =>
	`${q(process.execPath)} -e ${q(`require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(waiter(file))}, ...${args}], { detached: true, stdio: "ignore", env: ${env} }).unref()`)}`;
/**
 * A shell line that forks a process into a session of its own (`setsid`), which then runs `/bin/sleep`: macOS shows no
 * environment for a program that comes with it, but the fork keeps the run's file open, which proves it.
 */
const setsidSleep = (file: string) =>
	`perl -MPOSIX -e ${q(`my $p = fork(); if ($p == 0) { POSIX::setsid(); open(STDOUT, ">/dev/null"); open(STDERR, ">/dev/null"); exec("/bin/sleep", "${LONG_SECONDS}"); } open(my $f, ">", "${file}"); print $f $p; close($f);`)}`;
/** The process group and session leader `pid` is in, as `ps` says. */
const groupOf = (pid: number) => Number(execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim());

const boot = (switches: Record<string, string> = {}) => {
	const log = openSync(engineLog, "a");
	try {
		return spawn(process.execPath, [main], { env: { ...env, ...switches }, stdio: ["ignore", "ignore", log] });
	} finally {
		closeSync(log);
	}
};
let passed = false;
let engine: ChildProcess = boot();
/** Processes the test itself started, outside any command. */
const own: ChildProcess[] = [];
try {
	let client = await Client.attach(engine);
	const work = join(scratch, "work");
	mkdirSync(work);
	const { id: projectId } = await aProject(client, work, []);
	const agentId = (await client.call("projects.addAgent", { projectId, agent: { name: "Worker", access: "full", cwd: work } })).id;
	const { id: z } = await client.call("conversation.create", { agentId });
	await client.call("conversation.open", { id: z });
	await client.until("conversation open", () => client.conversations.get(z)?.state.agent.cwd === work);

	// ---- The issue's two reproductions, each with a child proved by its environment and one proved by its file
	for (const mode of ["background", "foreground"] as const) {
		const [byMarker, byFile, leaderFile] = [pidFile(`${mode}-detached-node`), pidFile(`${mode}-setsid-sleep`), pidFile(`${mode}-leader`)];
		const cmd = `${detachedNode(byMarker)}; ${setsidSleep(byFile)}; echo $$ > ${q(leaderFile)}; sleep ${LONG_SECONDS}`;
		const result = await client.tool(z, mode === "background" ? `/background ${cmd}` : `/bash ${cmd}`);
		const bg = result.details?.background?.id as string;
		assert.match(bg ?? "", /^bg-\d+$/, result.text);
		if (mode === "foreground") assert.match(result.text, /was moved to the background as bg-\d+ rather than stopped/, result.text);
		const [leader, marked, holding] = [await pidIn(leaderFile), await pidIn(byMarker), await pidIn(byFile)];
		await until("both children running", () => alive(marked) && alive(holding));
		for (const pid of [marked, holding]) assert.notEqual(groupOf(pid), leader, `${pid} is outside the command's group`);
		const answer = await client.background(z, { action: "stop", id: bg });
		assert.match(answer.text, new RegExp(`^Stopped ${bg} \\(.*\\) and everything it started, after \\d+ seconds?\\. That included 2 processes it had started outside its process group\\.$`), answer.text);
		await until(`${mode}: the command and both children outside its group stopped`, () => !alive(leader) && !alive(marked) && !alive(holding), { patience: AFTER_GRACE_MS });
		step(`a command ${mode === "foreground" ? "moved to" : "started in"} the background: a stop ends what it started in a session of its own, proved by its environment or its run's file, and says how many`);
	}

	// ---- What is not proved the command's is never signalled, beside what is
	{
		const other = randomBytes(16).toString("hex");
		const proved = pidFile("proved");
		const forged = pidFile("forged");
		const inArgs = pidFile("in-args");
		const otherName = pidFile("other-name");
		const leaderFile = pidFile("refusals-leader");
		const without = "Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== \"PI2_RUN\"))";
		const cmd = [
			detachedNode(proved),
			// Another run's marker in its environment.
			detachedNode(forged, `{ ...process.env, PI2_RUN: ${JSON.stringify(other)} }`),
			// This run's marker, but in its arguments rather than its environment.
			detachedNode(inArgs, without, `["PI2_RUN=" + process.env.PI2_RUN]`),
			// This run's marker under another name.
			detachedNode(otherName, `{ ...${without}, NOT_PI2_RUN: process.env.PI2_RUN }`),
			`echo $$ > ${q(leaderFile)}; sleep ${LONG_SECONDS}`,
		].join("; ");
		// And one the test starts itself, in a session of its own, with nothing of the command's.
		const unrelatedFile = pidFile("unrelated");
		const unrelated = spawn(process.execPath, ["-e", waiter(unrelatedFile)], { detached: true, stdio: "ignore", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
		own.push(unrelated);
		const result = await client.tool(z, `/background ${cmd}`);
		const bg = result.details?.background?.id as string;
		assert.match(bg ?? "", /^bg-\d+$/, result.text);
		const leader = await pidIn(leaderFile);
		const [yes, ...nos] = [await pidIn(proved), await pidIn(forged), await pidIn(inArgs), await pidIn(otherName), await pidIn(unrelatedFile)];
		const argsLine = execFileSync("/bin/ps", ["-ww", "-o", "command=", "-p", String(nos[1])], { encoding: "utf8" });
		assert.match(argsLine, /PI2_RUN=[0-9a-f]{32}/, `the look-alike names the run's marker in its arguments: ${argsLine}`);
		const answer = await client.background(z, { action: "stop", id: bg });
		assert.match(answer.text, new RegExp(`^Stopped ${bg} \\(.*\\) and everything it started, after \\d+ seconds?\\. That included 1 process it had started outside its process group\\.$`), answer.text);
		await until("the command and its proved child stopped", () => !alive(leader) && !alive(yes), { patience: AFTER_GRACE_MS });
		// Past the grace, when anything it signalled would have had its SIGKILL.
		await sleep(AFTER_GRACE_MS);
		const names = ["another run's marker", "the marker in its arguments", "the marker under another name", "a process the test started"];
		nos.forEach((pid, at) => assert.ok(alive(pid), `${names[at]}: not signalled`));
		for (const pid of nos) process.kill(pid, "SIGKILL");
		step("a stop leaves alone what is outside the command's group without its proof: another run's marker, the marker in arguments or under another name, an unrelated process");
	}

	// ---- The person's Stop, from Activity, goes the same way
	{
		const child = pidFile("person");
		const leaderFile = pidFile("person-leader");
		const { details } = await client.tool(z, `/background ${detachedNode(child)}; echo $$ > ${q(leaderFile)}; sleep ${LONG_SECONDS}`);
		const bg = details.background.id as string;
		const [leader, outside] = [await pidIn(leaderFile), await pidIn(child)];
		await client.call("background.stop", { id: bg });
		await until("the person's stop ended it and what it started outside its group", () => !alive(leader) && !alive(outside), { patience: AFTER_GRACE_MS });
		assert.ok(readFileSync(engineLog, "utf8").includes(`background command ${bg} of conversation ${z} stopped 1 process it had started outside its process group: ${outside}`), "engine.log names it");
		step("the person's Stop ends what the command started outside its group too, and engine.log says so");
	}

	// ---- A look that runs out of time signals nothing outside the group: the stop is of the group alone, and says so
	{
		await stop(engine);
		// A limit of a millisecond, which no `ps` meets: the look always runs out of time (PI2_STOP_LOOK_MS, a test switch).
		engine = boot({ PI2_STOP_LOOK_MS: "1" });
		client = await Client.attach(engine);
		await client.call("conversation.open", { id: z });
		const child = pidFile("late");
		const leaderFile = pidFile("late-leader");
		const { details } = await client.tool(z, `/background ${detachedNode(child)}; echo $$ > ${q(leaderFile)}; sleep ${LONG_SECONDS}`);
		const bg = details.background.id as string;
		const [leader, outside] = [await pidIn(leaderFile), await pidIn(child)];
		const answer = await client.background(z, { action: "stop", id: bg });
		assert.match(
			answer.text,
			new RegExp(`^Stopped ${bg} \\(.*\\) and everything it started, after \\d+ seconds?\\. The look for what it had started outside its process group did not finish in time, so nothing outside the group was stopped\\.$`),
			answer.text,
		);
		await until("the command's group stopped", () => !alive(leader), { patience: AFTER_GRACE_MS });
		await sleep(AFTER_GRACE_MS);
		assert.ok(alive(outside), "what it started outside its group was not signalled");
		assert.ok(
			readFileSync(engineLog, "utf8").includes(`the look for what background command ${bg} of conversation ${z} started outside its process group did not finish within 1 ms, so nothing outside the group was signalled`),
			"engine.log says the look ran out of time",
		);
		process.kill(outside, "SIGKILL");
		step("a look outside the group that runs out of time signals nothing outside it; the stop is of the group alone, and the answer and engine.log say so");
	}

	// ---- The look's limit is one deadline for all of it, and nothing is signalled past it (#1166). Its two gates hold it
	// where a busy Mac could: each step of the proof, as a `ps` or `lsof` held up until cut off at the time it was given
	// (PI2_STOP_PROOF_GATE), and the look once its proof is in, before its last check of the time (PI2_STOP_LOOK_GATE).
	// Twice the usual limit: the listing before the proof must fit in it, and it took more than five seconds at a load
	// average of 120. The steps held by the gate take the rest, so this is how long the first of these two steps takes.
	const LIMIT_MS = 10_000;
	const proofGate = join(scratch, "proof-gate");
	const lookGate = join(scratch, "look-gate");
	const unfinishedAnswer = (bg: string) =>
		new RegExp(`^Stopped ${bg} \\(.*\\) and everything it started, after \\d+ seconds?\\. The look for what it had started outside its process group did not finish in time, so nothing outside the group was stopped\\.$`);
	/** A command with a child outside its group that only its environment proves, started and running. */
	const withChild = async (name: string) => {
		const [child, leaderFile] = [pidFile(name), pidFile(`${name}-leader`)];
		const { details } = await client.tool(z, `/background ${detachedNode(child)}; echo $$ > ${q(leaderFile)}; sleep ${LONG_SECONDS}`);
		const bg = details.background.id as string;
		return { bg, leader: await pidIn(leaderFile), outside: await pidIn(child) };
	};
	{
		await stop(engine);
		engine = boot({ PI2_STOP_LOOK_MS: String(LIMIT_MS), PI2_STOP_PROOF_GATE: proofGate, PI2_STOP_LOOK_GATE: lookGate });
		client = await Client.attach(engine);
		await client.call("conversation.open", { id: z });
		// Each step of the proof is held for all the time it is given, so the first takes what the listing left.
		writeFileSync(proofGate, "");
		const { bg, leader, outside } = await withChild("shared");
		const answer = await client.background(z, { action: "stop", id: bg });
		assert.match(answer.text, unfinishedAnswer(bg), answer.text);
		assert.ok(existsSync(`${proofGate}.started`), `the listing before the proof used all of the ${LIMIT_MS} ms limit, so neither step of the proof was reached`);
		const given = readFileSync(`${proofGate}.started`, "utf8").trim().split("\n").map((line) => line.split(" "));
		assert.deepEqual(given.map(([name]) => name), ["file", "lines"], `both steps of the proof were held: ${JSON.stringify(given)}`);
		const [file, lines] = given.map(([, ms]) => Number(ms)) as [number, number];
		// What the first step was given is gone by the second, which gets the 1 ms floor: not a new allowance of its own.
		assert.ok(file > 0 && file <= LIMIT_MS && file + lines <= LIMIT_MS + 1, `the two steps were given ${file} and ${lines} ms of a ${LIMIT_MS} ms limit`);
		await until("the command's group stopped", () => !alive(leader), { patience: AFTER_GRACE_MS });
		await sleep(AFTER_GRACE_MS);
		assert.ok(alive(outside), "what it started outside its group was not signalled");
		process.kill(outside, "SIGKILL");
		rmSync(proofGate);
		step("the two steps of a stop's proof share the look's one limit: the second is given only what the first left");
	}
	{
		// The same command, through the same gate let go at once: its proof finds the child and it is stopped. So the look
		// held below reaches its last check with that child proved, and only that check keeps it from being signalled. The
		// engine says nothing of a proof while the look is held, so this run stands for that one.
		writeFileSync(lookGate, "");
		const found = await withChild("let-go");
		const answering = client.background(z, { action: "stop", id: found.bg });
		answering.catch(() => {});
		await until("the look held with its proof in", () => existsSync(`${lookGate}.started`));
		rmSync(lookGate);
		rmSync(`${lookGate}.started`);
		const answer = await answering;
		assert.match(answer.text, new RegExp(`^Stopped ${found.bg} \\(.*\\) and everything it started, after \\d+ seconds?\\. That included 1 process it had started outside its process group\\.$`), answer.text);
		await until("the command and the child its proof found stopped", () => !alive(found.leader) && !alive(found.outside), { patience: AFTER_GRACE_MS });
	}
	{
		// Every query meets its own limit, but the look is held once its proof is in until past its deadline.
		writeFileSync(lookGate, "");
		const { bg, leader, outside } = await withChild("held");
		const answering = client.background(z, { action: "stop", id: bg });
		answering.catch(() => {});
		await until("the look held with its proof in", () => existsSync(`${lookGate}.started`));
		// The deadline was set before the gate was reached, so it has passed by the end of a whole limit from here.
		await sleep(LIMIT_MS);
		rmSync(lookGate);
		const answer = await answering;
		assert.match(answer.text, unfinishedAnswer(bg), answer.text);
		await until("the command's group stopped", () => !alive(leader), { patience: AFTER_GRACE_MS });
		await sleep(AFTER_GRACE_MS);
		assert.ok(alive(outside), "what its proof found outside the group was not signalled once the time was up");
		assert.ok(
			readFileSync(engineLog, "utf8").includes(`the look for what background command ${bg} of conversation ${z} started outside its process group did not finish within ${LIMIT_MS} ms, so nothing outside the group was signalled`),
			"engine.log says the look ran out of time",
		);
		process.kill(outside, "SIGKILL");
		step("a look whose proof found the child but whose time ran out before its signals signals nothing outside the group");
	}
	console.log("PASS");
	passed = true;
} finally {
	if (running(engine)) {
		engine.kill("SIGTERM");
		await Promise.race([exited(engine), sleep(8_000)]);
		await stop(engine, "SIGKILL");
	}
	for (const child of own) if (running(child)) child.kill("SIGKILL");
	// Only a process that is still what this test started, never just a number that was written down.
	for (const pid of noted) {
		try {
			const line = execFileSync("/bin/ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
			if (line.includes(scratch) || line === `/bin/sleep ${LONG_SECONDS}` || line === `sleep ${LONG_SECONDS}`) process.kill(pid, "SIGKILL");
		} catch {
			// Gone, as it should be.
		}
	}
	if (!passed && existsSync(engineLog)) process.stderr.write(readFileSync(engineLog, "utf8"));
	rmSync(home, { recursive: true, force: true });
	rmSync(scratch, { recursive: true, force: true });
}
process.exit(0);
