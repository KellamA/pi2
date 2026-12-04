// Running a model on this Mac (src/localrun.ts, #291): real engines on a throwaway data folder, with a stand-in for the
// engine that serves the model (localserver.ts), which takes the real one's command line, speaks the same API, loads
// when the test lets it, and can be told to fail or crash. Start on first use, sharing it between conversations, the
// grace period, stopping when the last conversation stops using it (its pane closed, its model changed, archived, its work
// over), a stop by hand, a model that cannot start, a crash, a clean stop of the engine, and one left by an engine that
// was killed outright.

import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createModels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { STRATA } from "../src/localengine.ts";
import { Providers } from "../src/providers.ts";
import { EngineClient, exited, running, standInApp, stop, testKeychain, until } from "./patience.ts";
// The engine takes changes to what the person set only from its app's connection (#513): this test's connection stands
// for the app's, as the tests that answer for the person already do (#504).
process.env.PI2_APP_BUNDLE = standInApp();

const home = mkdtempSync(join(tmpdir(), "pi2-local-"));
const files = mkdtempSync(join(tmpdir(), "pi2-local-files-"));
const main = join(import.meta.dirname, "..", "src", "main.ts");
process.env.PI2_DEMO_TOKENS_PER_SECOND ??= "1000";
process.env.PI2_LOGIN_SHELL ??= "off";
const env = { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: testKeychain(`dev.pi2.credentials.test-local-${process.pid}`) };
const engineLog = join(home, "engine.log");

function step(name: string): void {
	console.log(`ok  ${name}`);
}

// ---- What is read from the engine's output, without an engine

assert.equal(STRATA.progress("loading model … 40%"), 0.4);
assert.equal(STRATA.progress("Loading tensors: 12.5 % done"), 0.125);
assert.equal(STRATA.progress("served 40% of requests"), undefined, "a percentage that is not about loading says nothing");
assert.equal(STRATA.progress("loading the vocabulary"), undefined);
assert.equal(STRATA.stage?.("[strata] starting the engine: reading the model's weights ..."), "starting the engine: reading the model's weights");
assert.equal(STRATA.stage?.("[strata] mapping the experts …"), "mapping the experts");
assert.equal(STRATA.stage?.("[strata] ready: http://127.0.0.1:4321/v1"), undefined, "being ready is not a stage of loading");
assert.equal(STRATA.stage?.("some other line"), undefined);
step("how far loading has got is read from what the engine prints");
{
	// A prepared model is served by Strata's control package, with its run config as pi² adjusts it, and Strata's own folders in pi²'s.
	const data = mkdtempSync(join(tmpdir(), "pi2-local-config-"));
	try {
		const written = join(data, "strata-m.json");
		writeFileSync(written, JSON.stringify({ exe: "component:strata-engine", args: ["--pack", "/p", "--max-context", "32768", "--mmap-experts", "--vision"], vision: { mmproj: "/m/v.gguf" }, log: "/c/strata-m.log", port: 8080 }));
		const engine = { version: "0.1.63", path: "/e/strata", folder: "/e", control: { version: "0.1.63", folder: "/c" } };
		const model = { id: "m", name: "M", pack: "IQ3_S", path: "/m/1.gguf", contextSize: 65_536, options: { parallel: 2 } };
		const served = STRATA.command(engine, { ...model, config: written }, 4321, data);
		const run = join(data, "local", "run", "m.json");
		assert.equal(served.program, "/c/python/bin/python3");
		assert.deepEqual(served.args, ["/c/serve/server.py", "--engine", "strata", "--config", run, "--host", "127.0.0.1", "--port", "4321", "--parallel", "2", "--shutdown-timeout", "2"]);
		const config = JSON.parse(readFileSync(run, "utf8"));
		assert.deepEqual(config.args, ["--pack", "/p", "--max-context", "65536", "--mmap-experts"], "the context size set now, and pictures left out while they are off");
		assert.equal(config.vision, undefined);
		assert.equal(config.log, join(data, "local", "logs", "m.engine.log"));
		assert.deepEqual(JSON.parse(readFileSync(written, "utf8")).args.at(-1), "--vision", "what setup wrote is left as it was");
		STRATA.command(engine, { ...model, config: written, options: { vision: true } }, 4321, data);
		assert.deepEqual(JSON.parse(readFileSync(run, "utf8")).args.slice(-4), ["--max-context", "65536", "--mmap-experts", "--vision"], "pictures on");
		assert.deepEqual(served.env, { HOME: join(data, "local/strata/home"), XDG_DATA_HOME: join(data, "local/strata/data"), STRATA_HOME: join(data, "local/strata/strata"), PYTHONNOUSERSITE: "1" });
		assert.deepEqual(served.unset, ["PYTHONHOME", "PYTHONPATH"]);
		assert.match(STRATA.missing?.(engine, model) ?? "", /^M is not prepared for Strata yet/, "a model not yet prepared cannot be started");
		assert.match(STRATA.missing?.({ version: "0.1.60", path: "/e/strata" }, { ...model, config: written }) ?? "", /from an earlier pi² and has no server/);
		assert.ok(!JSON.stringify(served).includes("key"), "no key on the command line");
		// Several requests at once only with an engine whose watchdog counts a batch window on a Mac as progress (#605).
		const parallel = (version: string, options: Record<string, unknown> = model.options) => {
			const args = STRATA.command({ ...engine, version }, { ...model, config: written, options }, 4321, data).args;
			return args[args.indexOf("--parallel") + 1];
		};
		assert.equal(parallel("0.1.60"), "1", "Strata 0.1.60 would stop itself with two answers written side by side for a minute");
		assert.equal(parallel("0.1.61"), "1");
		assert.equal(parallel("0.0.9"), "1");
		assert.equal(parallel("0.1.62"), "2");
		assert.equal(parallel("0.1.63"), "2");
		assert.equal(parallel("0.2.0"), "2");
		assert.equal(parallel("1.0.0"), "2");
		assert.equal(parallel("0.1.63", { parallel: 4 }), "4");
		assert.equal(parallel("0.1.63", {}), "1", "one when the setting is not there");
		assert.equal(parallel("0.1.63", { parallel: 0 }), "1");
		assert.equal(parallel("unknown"), "2", "an engine whose version does not read as numbers is taken at its word");
	} finally {
		rmSync(data, { recursive: true, force: true });
	}
}
step("a prepared model is started through Strata's control package with its run config, adjusted to its settings");
{
	// A section of the system prompt that changes mid-conversation goes in place, as a later system message, and the
	// first one stays byte for byte what it was: folded into it, the engine read the whole conversation again (#606).
	const bodies: { messages: { role: string; content: unknown }[]; tools?: unknown[] }[] = [];
	const server = createServer((request, response) => {
		let text = "";
		request.setEncoding("utf8").on("data", (chunk: string) => (text += chunk)).on("end", () => {
			bodies.push(JSON.parse(text));
			const chunk = (delta: Record<string, unknown>, finish: string | null = null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(`${chunk({ role: "assistant", content: "ok" })}${chunk({}, "stop")}data: [DONE]\n\n`);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const data = mkdtempSync(join(tmpdir(), "pi2-local-prompt-"));
	try {
		const providers = new Providers(data, new InMemoryCredentialStore(), () => "device", { builtins: (options) => createModels(options) });
		const setup = { engine: null, models: [{ id: "m", name: "M", pack: "Q2", path: "/m", contextSize: 32_768, options: {} }] };
		const port = (server.address() as { port: number }).port;
		providers.connectLocal({ setup: () => setup, lease: async () => ({ baseUrl: `http://127.0.0.1:${port}/v1`, key: "k", signal: new AbortController().signal, done: () => {} }) });
		const local = providers.models.getModel("local", "m")!;
		const tool = { name: "bash", description: "Run a command", parameters: { type: "object", properties: { command: { type: "string" } } } } as never;
		const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 1 });
		const first = [user("Start the tests in the background")];
		const answered = { role: "assistant", content: [{ type: "text", text: "Started." }], api: "openai-completions", provider: "local", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 };
		const update = { role: "system", content: "", sections: { background_commands: "- bg-1: `npm test`, running since 10:00." }, timestamp: 3 };
		for (const messages of [first, [...first, answered, update, user("Is it done?")]]) {
			const stream = providers.models.stream(local, { systemPrompt: "You are a worker.", tools: [tool], messages } as never, { reasoningEffort: "low" } as never);
			assert.equal((await stream.result()).stopReason, "stop");
		}
		assert.equal(bodies.length, 2);
		assert.deepEqual(bodies[1]!.messages[0], bodies[0]!.messages[0], "the first system message is the same in both requests");
		assert.deepEqual(bodies[1]!.tools, bodies[0]!.tools);
		assert.deepEqual(
			bodies[1]!.messages.map((message) => message.role),
			["system", "user", "assistant", "system", "user"],
			"the update is a later system message, where it happened, which Strata's server makes a user message in place",
		);
		assert.match(String(bodies[1]!.messages[3]!.content), /^Updated system prompt section "background_commands":\n\n- bg-1: `npm test`/);
	} finally {
		server.close();
		rmSync(data, { recursive: true, force: true });
	}
}
step("a section of the system prompt that changes is sent in place, and the prompt's start stays the same");

// ---- The stand-in, as the engine set up on this Mac, and the models it serves

// Strata's control package, whose Python runs the stand-in in place of its server, and the engine beside it.
const standIn = join(files, "python", "bin", "python3");
mkdirSync(dirname(standIn), { recursive: true });
writeFileSync(standIn, `#!/bin/sh\nshift\nexec "${process.execPath}" "${join(import.meta.dirname, "localserver.ts")}" "$@"\n`);
chmodSync(standIn, 0o755);
/** A model's behaviour, and the run config Strata's setup would have written for it, naming it as the engine's model file. */
const model = (name: string, behaviour: Record<string, unknown>) => {
	const path = join(files, `${name}.json`);
	writeFileSync(path, JSON.stringify(behaviour));
	writeFileSync(join(files, `strata-${name}.json`), JSON.stringify({ exe: "component:strata-engine", args: ["--native", path, "--max-context", "32768", "--vision"], vision: { mmproj: "x" } }));
	return path;
};
const config = (name: string) => join(files, `strata-${name}.json`);
const gate = join(files, "alpha.loaded");
const alpha = model("alpha", { gate });
const beta = model("beta", { child: true, ignoreTerm: true });
const broken = model("broken", { fail: "not enough memory to load this model" });
writeFileSync(
	join(home, "local-models.json"),
	JSON.stringify({
		// The downloads piece drops an engine whose folders are gone; these are there. A version that takes several requests at once (#605).
		engine: { version: "0.1.63-test", path: standIn, folder: files, control: { version: "0.1.63-test", folder: files } },
		models: [
			{ id: "alpha", name: "Alpha (stand-in)", pack: "Q2", path: alpha, contextSize: 40_960, config: config("alpha"), options: { parallel: 2, unknown: "kept" } },
			{ id: "beta", name: "Beta (stand-in)", pack: "Q2", path: beta, contextSize: 8_192, config: config("beta"), options: { vision: true, visionFile: join(files, "beta.mmproj") } },
			{ id: "broken", name: "Broken (stand-in)", pack: "Q2", path: broken, contextSize: 8_192, config: config("broken"), options: {} },
			{ id: "unprepared", name: "Unprepared (stand-in)", pack: "Q2", path: alpha, contextSize: 8_192, options: {} },
		],
	}),
);

type Event = Record<string, any>;
class Client extends EngineClient {
	static async attach(engine: ChildProcess): Promise<Client> {
		const client = await Client.connect(engine, home);
		await client.until("first events", () => client.events.providers && client.events["local.running"]);
		return client;
	}
	/** The servers the engine says are running, by model. */
	server(id: string): any {
		return this.events["local.running"]?.running.find((each: Event) => each.id === id);
	}
	state(id: number): any {
		return this.conversations.get(id)?.state;
	}
	retries(id: number): Event[] {
		return this.conversations.get(id)?.items.filter((item: Event) => item.kind === "marker" && item.text === "The model on this Mac stopped and was started again. Carrying on.") ?? [];
	}
	answers(id: number): Event[] {
		return this.conversations.get(id)?.items.filter((item: Event) => item.kind === "assistant") ?? [];
	}
	/** Sends a message and waits for its answer, or for the run to end without one; returns the last answer. */
	async ask(id: number, text: string): Promise<Event> {
		const before = this.answers(id).length;
		await this.call("submit", { id, text });
		return await this.until(`an answer to ${text}`, () => {
			const state = this.state(id);
			if (state === undefined || state.busy) return undefined;
			return this.answers(id).length > before ? this.answers(id).at(-1) : state.failure !== null ? { failure: state.failure } : undefined;
		});
	}
	async conversation(modelId: string): Promise<number> {
		const { id } = await this.call("conversation.create", { model: { provider: "local", modelId } });
		await this.call("conversation.open", { id });
		await this.until("its state", () => this.state(id));
		return id;
	}
	show(...ids: number[]): Promise<unknown> {
		return this.call("conversations.shown", { ids });
	}
}

const boot = (extra: Record<string, string> = {}) => {
	const log = openSync(engineLog, "a");
	try {
		return spawn(process.execPath, [main], { env: { ...env, ...extra }, stdio: ["ignore", "ignore", log] });
	} finally {
		closeSync(log);
	}
};
const logged = () => (existsSync(engineLog) ? readFileSync(engineLog, "utf8") : "");
/** Whether a process runs: one that has ended and waits only to be reaped (Z) runs nothing. */
const alive = (pid: number) => {
	try {
		return !execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().startsWith("Z");
	} catch {
		return false;
	}
};
const pidOf = (path: string, suffix = ".pid") => Number(readFileSync(`${path}${suffix}`, "utf8"));
/** Every process this test may have started through an engine, to be sure none outlives it. */
const started = new Set<number>();
const note = (pid: number) => (started.add(pid), pid);

let passed = false;
let engine: ChildProcess = boot({ PI2_LOCAL_GRACE_SECONDS: "3600", PI2_LOCAL_RUN_RETRY_MS: "0" });
try {
	let client = await Client.attach(engine);

	// ---- In the selector, set up but not running
	const listed = client.events.providers.models.filter((each: Event) => each.provider === "local");
	assert.deepEqual(
		listed.map((each: Event) => [each.id, each.name, each.providerName, each.contextWindow, each.vision]),
		[
			["alpha", "Alpha (stand-in)", "On this Mac", 40_960, false],
			["beta", "Beta (stand-in)", "On this Mac", 8_192, true],
			["broken", "Broken (stand-in)", "On this Mac", 8_192, false],
			["unprepared", "Unprepared (stand-in)", "On this Mac", 8_192, false],
		],
		"every model set up is offered, under On this Mac, with its context size, whether or not it runs",
	);
	const provider = client.events.providers.providers.find((each: Event) => each.id === "local");
	assert.equal(provider.kind, "local");
	assert.equal(provider.keyAuth, false, "it asks for no key");
	assert.deepEqual(client.events["local.running"].running, [], "nothing runs at first");
	const status = await client.call("local.status");
	assert.equal(status.engine.installed.path, standIn);
	assert.deepEqual(status.running, []);
	step("models set up on this Mac are offered under On this Mac, and none runs until one is used");

	// ---- Start on first use; a message sent while it loads waits and is answered
	const a = await client.conversation("alpha");
	assert.equal(client.state(a).local.status, "stopped", "a conversation with the model, not shown and not working, does not start it");
	assert.equal(client.state(a).agent.thinkingLevel, "medium", "a new conversation with a model on this Mac thinks at Medium");
	assert.equal(client.server("alpha"), undefined);
	await client.show(a);
	const loading = await client.until("alpha starting", () => client.server("alpha"));
	assert.equal(loading.status, "starting");
	await client.until("the conversation says it is starting, and how far it has got", () => client.state(a).local.status === "starting" && client.state(a).local.progress === 0.4);
	await client.until("and what the engine says it is doing", () => client.state(a).local.stage === "mapping the experts");
	const alphaPid = note(await until("the stand-in's pid", () => existsSync(`${alpha}.pid`) && pidOf(alpha)));
	await client.call("submit", { id: a, text: "hello while loading" });
	await client.until("the message waits", () => client.state(a).busy === true);
	assert.equal(client.answers(a).length, 0, "it is not answered before the model has loaded");
	assert.equal(client.state(a).failure, null, "nor refused");
	writeFileSync(gate, "");
	const first = await client.ask(a, "hello again");
	assert.match(client.answers(a)[0].text, /^You said: hello while loading/, "the message sent while it loaded is answered once it has");
	assert.match(first.text, /^You said: hello again/);
	assert.equal(client.server("alpha").status, "ready");
	assert.equal(client.state(a).local.status, "ready");
	assert.deepEqual(client.server("alpha").users, [a]);
	// Its process: the command line localengine.ts gives Strata's server, on 127.0.0.1 only, a group of its own with the
	// run's marker, and the run config adjusted to the model's settings.
	const args = JSON.parse(readFileSync(`${alpha}.args`, "utf8")) as string[];
	assert.deepEqual(args.slice(0, 7), ["--engine", "strata", "--config", join(home, "local", "run", "alpha.json"), "--host", "127.0.0.1", "--port"]);
	assert.deepEqual(args.slice(8), ["--parallel", "2", "--shutdown-timeout", "2"]);
	assert.deepEqual(JSON.parse(readFileSync(`${alpha}.config`, "utf8")).args, ["--native", alpha, "--max-context", "40960"]);
	assert.equal(client.server("alpha").pid, alphaPid);
	assert.equal(Number(execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(alphaPid)], { encoding: "utf8" }).trim()), alphaPid, "it leads a process group of its own");
	assert.match(execFileSync("/bin/ps", ["-E", "-ww", "-o", "command=", "-p", String(alphaPid)], { encoding: "utf8" }), /PI2_RUN=[0-9a-f]{32}/, "it carries the run's marker");
	step("a conversation shown with a model on this Mac starts it, says so, and a message sent while it loads is answered once it has");

	// ---- Shared between conversations
	const b = await client.conversation("alpha");
	await client.show(a, b);
	assert.match((await client.ask(b, "from b")).text, /^You said: from b/);
	await client.until("both use it", () => client.server("alpha")?.users.length === 2);
	assert.equal(client.server("alpha").pid, alphaPid, "the second conversation uses the model already loaded");
	assert.equal(client.events["local.running"].running.length, 1);
	step("several conversations share the one loaded model");

	// ---- The grace period
	await client.show();
	const waiting = await client.until("counting down", () => client.server("alpha")?.stopsAt);
	assert.ok(waiting > Date.now() + 60_000, "with nobody using it, it stays loaded for the grace period");
	assert.equal(client.server("alpha").status, "ready");
	await client.show(b);
	await client.until("no longer counting down", () => client.server("alpha")?.stopsAt === null);
	assert.equal(client.server("alpha").pid, alphaPid, "a conversation shown again within the grace period finds it still loaded");
	step("with no conversation using it, it stays loaded for the grace period, and one shown meanwhile keeps it");

	// ---- Stopped by hand
	await client.call("local.stop", { id: "alpha" });
	await client.until("stopped", () => client.server("alpha") === undefined && !alive(alphaPid));
	await client.until("the conversation says it is stopped", () => client.state(b).local.status === "stopped");
	const c = await client.call("conversation.create", {});
	await client.show(b, c.id);
	// A look at who uses what has come and gone (the demo conversation's): the open conversation has not started it again.
	await client.call("local.status");
	assert.equal(client.server("alpha"), undefined, "a model stopped by hand is not started again by itself");
	const again = await client.ask(b, "after the stop");
	assert.match(again.text, /^You said: after the stop/, "the next message starts it again");
	const alphaPid2 = note(client.server("alpha").pid);
	assert.notEqual(alphaPid2, alphaPid);
	step("Stop by hand stops it; the conversations using it are not broken, and the next message starts it again");

	// ---- Strata's server stays up but answers with its engine's exit code.
	const single = await client.conversation("alpha");
	const once = join(files, "once");
	assert.match((await client.ask(single, `/engine-stop ${once} 1`)).text, /^You said: \/engine-stop/);
	assert.equal(client.retries(single).length, 1);
	assert.equal(client.answers(single).length, 1, "no interrupted answer alongside the notice");
	const prompts = JSON.parse(readFileSync(once, "utf8"));
	assert.equal(prompts.length, 2);
	assert.deepEqual(prompts[0], prompts[1], "neither the error nor the notice goes to the model");
	assert.equal(client.server("alpha").pid, alphaPid2, "Strata's HTTP server restarts its own engine");
	step("the engine-exit error is tried again, with one display-only notice");

	const sharedA = await client.conversation("alpha");
	const sharedB = await client.conversation("alpha");
	const fileA = join(files, "shared-a");
	const fileB = join(files, "shared-b");
	const both = join(files, "shared-fail");
	const answerA = client.ask(sharedA, `/engine-stop ${fileA} 1 ${both}`);
	const answerB = client.ask(sharedB, `/engine-stop ${fileB} 1 ${both}`);
	await until("both requests reached the same server", () => existsSync(fileA) && existsSync(fileB));
	writeFileSync(both, "");
	for (const [id, answer] of [[sharedA, await answerA], [sharedB, await answerB]] as const) {
		assert.match(answer.text, /^You said: \/engine-stop/);
		assert.equal(client.retries(id).length, 1);
	}
	step("both conversations on one model carry on after a shared engine stop");

	const repeated = join(files, "repeated");
	const terminal = await client.ask(single, `/engine-stop ${repeated} 4`);
	assert.match(terminal.error, /the engine stopped unexpectedly \(exit code -6\); the next request restarts it/);
	assert.match(terminal.error, /What Strata printed is in its log, .*alpha\.log\./);
	assert.equal(client.state(single).failure.reason, "model_error");
	assert.equal(JSON.parse(readFileSync(repeated, "utf8")).length, 4, "the initial stop plus three failed recovery attempts");
	assert.equal(client.retries(single).length, 4, "three new notices, in addition to the first run's one");
	step("three failed tries end the run with the original reason and the model's log");

	const resetting = await client.conversation("alpha");
	const reset = join(files, "reset");
	assert.match((await client.ask(resetting, `/engine-stop ${reset} 3 tool`)).text, /^You said: \/engine-stop/);
	assert.equal(client.retries(resetting).length, 6, "a successful tool-call response resets the count in the same run");
	assert.equal(JSON.parse(readFileSync(`${reset}.after-tool`, "utf8")).length, 4);
	step("a successful request resets the budget before the next request in the same run");

	// ---- A dropped connection (no HTTP error response). Keep the process alive so the zero-delay retry does not
	// race the process exit notification. Test the process exit separately below.
	const after = await client.ask(b, "/drop now");
	assert.equal(after.text, "You said: /drop now", "the same run is answered after a dropped connection");
	assert.equal(client.retries(b).length, 1);
	assert.equal(client.server("alpha").pid, alphaPid2);
	step("a dropped connection in the middle of an answer also carries on");

	// ---- A server that exits unexpectedly while idle is started by the next request.
	process.kill(alphaPid2, "SIGKILL");
	await client.until("the server exit is reported", () => client.server("alpha") === undefined && client.state(b).local.status === "failed");
	assert.match(logged(), /alpha stopped unexpectedly: Strata was ended by SIGKILL/);
	assert.equal((await client.ask(b, "after the server exited")).text, "You said: after the server exited");
	assert.notEqual(note(client.server("alpha").pid), alphaPid2);
	step("an unexpected server exit is noted, and the next message starts it again");

	// ---- A model that cannot start says why
	const d = await client.conversation("broken");
	await client.show(b, d);
	await client.until("it failed", () => client.state(d).local.status === "failed");
	const failed = client.state(d).local;
	assert.equal(failed.error, "Strata exited with code 1 before the model was loaded");
	assert.ok(failed.lines.includes("error: not enough memory to load this model"), `the end of its log is shown: ${failed.lines}`);
	assert.equal(failed.log, join(home, "local", "logs", "broken.log"));
	const refused = await client.ask(d, "hello");
	const said = client.answers(d).at(-1)?.error ?? refused.failure?.detail ?? "";
	assert.match(said, /^Broken \(stand-in\) could not be started on this Mac: Strata exited with code 1 before the model was loaded\. What Strata printed is in its log, .*broken\.log\.$/);
	assert.equal(isRetryableAssistantError({ role: "assistant", stopReason: "error", errorMessage: said } as never), false, "it is not asked again and again");
	step("a model that cannot start says why in the conversation, and where its log is");

	// ---- One whose files are here but that Strata's setup has not prepared yet
	const u = await client.conversation("unprepared");
	await client.show(b, u);
	const early = await client.ask(u, "hello");
	assert.match(client.answers(u).at(-1)?.error ?? early.failure?.detail ?? "", /^Unprepared \(stand-in\) is not prepared for Strata yet/);
	assert.equal(client.server("unprepared"), undefined, "nothing is started for it");
	step("a model not yet prepared is not started, and a message to it says why");

	// ---- Left over by an engine killed outright
	const e = await client.conversation("beta");
	await client.show(e);
	await client.until("beta ready", () => client.server("beta")?.status === "ready");
	const betaPid = note(pidOf(beta));
	const betaChild = note(pidOf(beta, ".child"));
	await client.until("its process on record", () => client.server("beta")?.recorded === true);
	assert.notEqual(Number(execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(betaChild)], { encoding: "utf8" }).trim()), betaPid, "what it started is in a group of its own, as Strata's engine is");
	await stop(engine, "SIGKILL");
	assert.ok(alive(betaPid) && alive(betaChild), "an engine killed outright leaves it running for the moment");
	engine = boot({ PI2_LOCAL_GRACE_SECONDS: "0", PI2_LOCAL_RUN_RETRY_MS: "1000000000" });
	client = await Client.attach(engine);
	await until("the next engine stops it, what it started too, though it ignores SIGTERM", () => !alive(betaPid) && !alive(betaChild));
	assert.match(logged(), /beta on this Mac, left by the last engine, was stopped/);
	step("one left running by an engine that was killed outright is stopped by the next, with what it started");

	// ---- Stops when the last conversation stops using it (no grace period here)
	await client.call("conversation.open", { id: a });
	await client.show(a);
	await client.until("alpha ready", () => client.server("alpha")?.status === "ready");
	let pid = note(client.server("alpha").pid);
	await client.show();
	await client.until("stopped", () => client.server("alpha") === undefined && !alive(pid));
	assert.equal((await client.call("local.status")).ended.alpha.how, "was stopped because no conversation was using it");
	step("once its pane is closed and nothing else uses it, it stops after the grace period");

	// ---- A conversation at work counts while not shown
	const hold = join(files, "hold");
	await client.show(a);
	await client.call("submit", { id: a, text: `/hold ${hold}` });
	await client.until("answering", () => client.state(a).busy && client.server("alpha")?.status === "ready");
	pid = note(client.server("alpha").pid);
	await client.show();
	await client.until("still used, by the work", () => client.server("alpha")?.users.includes(a));
	writeFileSync(hold, "");
	await client.until("answered", () => !client.state(a).busy && client.answers(a).at(-1)?.text.includes("/hold"));
	assert.equal(client.answers(a).at(-1)?.error ?? null, null, "the answer was not cut off");
	await client.until("stopped once the work is over", () => client.server("alpha") === undefined && !alive(pid));
	step("a conversation whose agent is working uses the model while not shown, and stops counting when the work ends");

	// ---- Its model changed, or archived
	await client.show(a);
	await client.until("alpha ready", () => client.server("alpha")?.status === "ready");
	pid = note(client.server("alpha").pid);
	await client.call("conversation.configure", { id: a, model: { provider: "demo", modelId: "demo-1" } });
	await client.until("stopped once its model changed", () => client.server("alpha") === undefined && !alive(pid));
	await client.until("not about a model on this Mac any more", () => client.state(a).local === null);
	await client.call("conversation.configure", { id: a, model: { provider: "local", modelId: "alpha" } });
	await client.until("started again for the model switched to", () => client.server("alpha")?.status === "ready");
	pid = note(client.server("alpha").pid);
	await client.call("conversation.archive", { id: a });
	await client.until("stopped once archived", () => client.server("alpha") === undefined && !alive(pid));
	step("a conversation stops counting when its model is changed or it is archived, and switching to the model starts it");

	// ---- Stop during a durable retry sleep. Its deadline is longer than the test's hang guard.
	const stopping = await client.conversation("alpha");
	const paused = join(files, "paused");
	await client.call("submit", { id: stopping, text: `/engine-stop ${paused} 1` });
	await client.until("the run is sleeping before the retry", () => client.state(stopping).retry?.at > Date.now());
	await client.call("abort", { id: stopping });
	await client.until("Stop ended the run", () => client.state(stopping).busy === false);
	assert.equal(client.state(stopping).retry, null);
	assert.equal(client.retries(stopping).length, 0, "no notice for a retry that did not happen");
	assert.equal(JSON.parse(readFileSync(paused, "utf8")).length, 1, "no second request");
	step("Stop ends a retry pause without asking the model again");

	// ---- A clean stop of the engine stops it within its deadline
	await client.show(e);
	await client.until("beta ready", () => client.server("beta")?.status === "ready");
	const betaPid2 = note(pidOf(beta));
	const betaChild2 = note(pidOf(beta, ".child"));
	engine.kill("SIGTERM");
	await exited(engine);
	// The engine has sent both SIGKILL by the time it exits, but a process killed a moment ago is listed as running until
	// it has run its exit, which on a busy Mac can come after the engine's: one look at `ps` then could miss it (#791).
	// Each runs for ever by itself, so only the stop can end them, and a stop that missed one still fails here.
	await until("a clean stop of the engine stops the model, and what it started, though it ignores SIGTERM", () => !alive(betaPid2) && !alive(betaChild2));
	const took = Number(/stopped cleanly in (\d+) ms/.exec(logged().split("\n").filter((line) => line.includes("stopped cleanly")).at(-1) ?? "")?.[1]);
	assert.ok(took <= 5_000, `within the five seconds the app gives the engine: ${took} ms`);
	step("a clean stop of the engine stops the model it runs, in time");

	console.log("PASS");
	passed = true;
} finally {
	if (running(engine)) await stop(engine, "SIGKILL");
	for (const pid of started) {
		try {
			const line = execFileSync("/bin/ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
			if (line.includes("localserver.ts") || line.includes("setInterval")) process.kill(pid, "SIGKILL");
		} catch {
			// Gone, as it should be.
		}
	}
	if (!passed && existsSync(engineLog)) process.stderr.write(readFileSync(engineLog, "utf8"));
	rmSync(home, { recursive: true, force: true });
	rmSync(files, { recursive: true, force: true });
}
process.exit(0);
