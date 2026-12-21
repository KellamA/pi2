
// An MCP server run as a program has environment variables of its own (src/mcp.ts, issue #273), kept as an agent's are
// (src/variables.ts, issue #96): values in a Keychain service of this run's own, never in mcp.json or a backup; the
// same names refused; a change starts the server again without cutting off a call running on it (#138); removing the
// server removes its values. The stand-in server reports the environment it was started with, through a tool and in a
// file it writes as it starts, and has a tool that answers only once a file is there.
//
// Each stand-in keeps a connection to this test, on a socket in the test's own folder, for as long as it runs: the test
// tells it has ended when that closes, however it ended, and asks it to end on it. A stand-in ends by itself when its
// input closes, a held call or not, when asked, and when the test is gone; the test never signals one (#1749).

import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { KeychainObjects } from "../src/credentials.ts";
import { guardRestoredMcp, McpServers, serverVariablesAccount } from "../src/mcp.ts";
import { socketPathFor } from "../src/socket.ts";
import { refusal, type VariableObjects, VariableValues } from "../src/variables.ts";
import { EngineClient, running, standInApp, stop, testKeychain, until } from "./patience.ts";
// The engine takes changes to what the person set only from its app's connection (#513): this test's connection stands
// for the app's, as the tests that answer for the person already do (#504).
process.env.PI2_APP_BUNDLE = standInApp();

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi2-mcpvariables-")));
const main = join(import.meta.dirname, "..", "src", "main.ts");
// This run's own, never the real one, so that runs side by side do not share values.
const SERVICE = testKeychain(`dev.pi2.credentials.test-mcpvariables-${process.pid}`);
const engines: ChildProcess[] = [];
/** Every server process started, from the file the servers write: name and process number. */
const startsFile = join(scratch, "starts");

function step(name: string): void {
	console.log(`ok  ${name}`);
}

/** One of this run's stand-ins, by the connection it keeps to the test while it runs; `bye` is how it said it ended. */
type StandIn = { name: string; pid: number; socket: Socket; closed: boolean; pongs: number; bye?: string };
const standIns = new Map<number, StandIn>();
let tearingDown = false;
// In the test's own folder (mkdtemp's, which only this user can enter), so that only this run's stand-ins reach it.
const control = createServer((socket) => {
	let standIn: StandIn | undefined;
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("error", () => {});
	socket.on("close", () => {
		if (standIn !== undefined) standIn.closed = true;
	});
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		const lines = buffer.split("\n");
		buffer = lines.pop()!;
		for (const line of lines) {
			if (standIn === undefined) {
				const [word, name, pid] = line.split(" ");
				if (word !== "hello" || name === undefined || !/^[1-9][0-9]*$/.test(pid ?? "")) return void socket.destroy();
				standIn = { name, pid: Number(pid), socket, closed: false, pongs: 0 };
				standIns.set(standIn.pid, standIn);
				// It writes nothing and reads no input until welcomed, so every start the test reads is of one it knows.
				socket.write(tearingDown ? "stop\n" : "welcome\n");
			} else if (line === "pong") standIn.pongs++;
			else if (line.startsWith("bye ")) standIn.bye = line.slice(4);
		}
	});
});
await new Promise<void>((resolve, reject) => control.once("error", reject).listen(join(scratch, "ctl"), resolve));
/** Whether the stand-in `pid` has ended: its connection to the test is closed. */
const gone = (pid: number): boolean => standIns.get(pid)?.closed === true;
/** Whether the stand-in `pid` is running now: it answers on its connection. */
async function answers(pid: number): Promise<boolean> {
	const standIn = standIns.get(pid);
	if (standIn === undefined || standIn.closed) return false;
	const before = standIn.pongs;
	standIn.socket.write("ping\n");
	return (await until(`stand-in ${pid} to answer`, () => standIn.pongs > before || (standIn.closed && "ended"))) === true;
}
/**
 * Asks every stand-in of this run's that is still running to end, and waits until each has. One that does not is named
 * and left, never signalled; the test then fails. Closing the connections then ends any that started meanwhile.
 */
async function standDown(): Promise<void> {
	tearingDown = true;
	const left = [...standIns.values()].filter((standIn) => !standIn.closed);
	for (const standIn of left) standIn.socket.write("stop\n");
	try {
		await until("this run's stand-ins to end as asked", () => left.every((standIn) => standIn.closed));
	} catch {
		const names = left.filter((standIn) => !standIn.closed).map((standIn) => `${standIn.name} (${standIn.pid})`);
		console.error(`Stand-ins that did not end when asked, left running: ${names.join(", ")}`);
		process.exitCode = 1;
	}
	control.close();
	for (const standIn of standIns.values()) standIn.socket.destroy();
}
function starts(name: string): { name: string; pid: number }[] {
	const lines = existsSync(startsFile) ? readFileSync(startsFile, "utf8").split("\n").filter((line) => line !== "") : [];
	return lines.map((line) => line.split(" ")).map(([server, pid]) => ({ name: server!, pid: Number(pid) })).filter((start) => start.name === name);
}
/** The environment the server process `pid` was started with, as it wrote it down. */
const envOf = (pid: number): Record<string, string> => JSON.parse(readFileSync(join(scratch, `env-${pid}.json`), "utf8"));
const keychain = (account: string) => spawnSync("/usr/bin/security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"], { encoding: "utf8" });
/** Every file under `folder` that holds `text`. */
const holding = (folder: string, text: string): string[] =>
	readdirSync(folder, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && readFileSync(join(entry.parentPath, entry.name)).includes(text))
		.map((entry) => join(entry.parentPath, entry.name));

// `node server.mjs <name> <starts file> <scratch>`: says hello to the test on its socket and, welcomed, writes its
// environment to env-<pid>.json, then says it started; answers `env` with its environment, and `hold` once the file
// named in its arguments is there (saying first, in the file `held`, that it holds). It ends, saying why and how many
// calls it held, when its input closes, when the test asks, and at once when the test's connection closes.
const serverPath = join(scratch, "server.mjs");
writeFileSync(
	serverPath,
	`
import { appendFileSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
const [name, startsFile, folder] = process.argv.slice(2);
const holding = new Set();
const control = connect(join(folder, "ctl"));
control.setEncoding("utf8");
control.on("error", () => {});
control.on("close", () => process.exit(0));
let ending = false;
// Exiting stops every held call's timer with it, which would otherwise keep the process running.
const end = (why) => {
	if (ending) return;
	ending = true;
	control.write("bye " + why + ", holding " + holding.size + "\\n", () => process.exit(0));
};
let buffer = "";
control.on("data", (chunk) => {
	buffer += chunk;
	const lines = buffer.split("\\n");
	buffer = lines.pop();
	for (const line of lines) {
		if (line === "welcome") start();
		else if (line === "ping") control.write("pong\\n");
		else if (line === "stop") end("asked to stop");
	}
});
control.write("hello " + name + " " + process.pid + "\\n");
function start() {
const envFile = join(folder, "env-" + process.pid + ".json");
writeFileSync(envFile + ".part", JSON.stringify(process.env));
renameSync(envFile + ".part", envFile);
appendFileSync(startsFile, name + " " + process.pid + "\\n");
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
const text = (id, value) => reply(id, { content: [{ type: "text", text: value }] });
const schema = { type: "object", properties: { gate: { type: "string" }, held: { type: "string" } } };
createInterface({ input: process.stdin }).on("close", () => end("input closed")).on("line", (line) => {
	const message = JSON.parse(line);
	if (message.method === "initialize") reply(message.id, { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: "1" } });
	else if (message.method === "tools/list") reply(message.id, { tools: [
		{ name: "env", description: "Say what this process sees", inputSchema: schema, annotations: { readOnlyHint: true } },
		{ name: "hold", description: "Answer once a file is there", inputSchema: schema, annotations: { readOnlyHint: true } },
	] });
	else if (message.method === "tools/call" && message.params.name === "env") text(message.id, JSON.stringify({ pid: process.pid, env: process.env }));
	else if (message.method === "tools/call") {
		writeFileSync(message.params.arguments.held, String(process.pid));
		const wait = setInterval(() => {
			if (!existsSync(message.params.arguments.gate)) return;
			clearInterval(wait);
			holding.delete(wait);
			text(message.id, "held by " + process.pid);
		}, 25);
		holding.add(wait);
	}
	else if (message.id !== undefined) reply(message.id, {});
});
}
`,
);
const serverConfig = (id: string, name: string) => ({ id, name, transport: "stdio", command: process.execPath, args: [serverPath, id, startsFile, scratch], enabled: true });

try {
	// ---- The stand-ins themselves: one holding a call ends by itself when its input closes, and when this test asks
	// with its input still open, rather than being kept running by the held call's timer (#1749)

	for (const [how, why] of [["input", "input closed"], ["asked", "asked to stop"]] as const) {
		const call = { held: join(scratch, `held-${how}`), gate: join(scratch, `gate-${how}`) };
		const probe = spawn(process.execPath, [serverPath, `probe-${how}`, startsFile, scratch], { stdio: ["pipe", "ignore", "inherit"], env: {} });
		probe.stdin!.on("error", () => {});
		probe.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hold", arguments: call } })}\n`);
		await until(`stand-in probe-${how} to hold the call`, () => existsSync(call.held) && readFileSync(call.held, "utf8") !== "");
		const pid = probe.pid!;
		assert.ok(await answers(pid), "the stand-in runs while it holds the call");
		if (how === "input") probe.stdin!.end();
		else standIns.get(pid)!.socket.write("stop\n");
		await until(`stand-in probe-${how} to end`, () => !running(probe) && gone(pid));
		assert.deepEqual([probe.exitCode, probe.signalCode], [0, null], "it ended by itself, not by a signal");
		assert.equal(standIns.get(pid)!.bye, `${why}, holding 1`, "with the call still held");
		assert.ok(!existsSync(call.gate));
		probe.stdin!.destroy();
	}
	step("a stand-in holding a call ends by itself when its input closes, and when the test asks");

	// ---- In the engine's own process, calling the tools as a conversation would

	{
		const home = join(scratch, "unit");
		mkdirSync(home);
		writeFileSync(join(home, "mcp.json"), JSON.stringify([serverConfig("tok", "Tok"), { id: "web", name: "Web", transport: "http", url: "https://mcp.example.invalid/mcp", enabled: false }]));
		const credentials = { list: async () => [], read: async () => undefined, modify: async () => {}, delete: async () => {} };
		const open = () => new McpServers(home, credentials as never, new VariableValues(new KeychainObjects(SERVICE)));
		let servers = open();
		const logged: string[] = [];
		servers.log = (...parts) => void logged.push(parts.join(" "));
		const server = (id: string) => servers.list().find((s) => s.id === id)!;
		/** Calls tool `name` of server `id` the way the engine runs a tool, through the extension as it is now. */
		const callTool = async (id: string, name: string, args: object = {}): Promise<string> => {
			const toolName = server(id).tools.find((tool) => tool.name === name)!.toolName;
			const registration = servers.extension().tools!.find((tool) => tool.name === toolName) as any;
			const result = await registration.execute(args, {}, { abortSignal: new AbortController().signal });
			assert.equal(result.isError, false);
			return result.output.map((block: { text: string }) => block.text).join("");
		};
		/** What the server answering now sees. */
		const seen = async (): Promise<{ pid: number; env: Record<string, string> }> => JSON.parse(await callTool("tok", "env"));
		const saved = () => JSON.parse(readFileSync(join(home, "mcp.json"), "utf8")).find((config: { id: string }) => config.id === "tok");
		const TOKEN = `token-${randomUUID()}`;
		try {
			await servers.start();
			assert.equal(server("tok").status, "connected", server("tok").error ?? "");
			const [first] = starts("tok");
			assert.equal(envOf(first!.pid).SERVER_TOKEN, undefined);

			// Set with a call running on the copy that has none.
			const call = { held: join(scratch, "held-1"), gate: join(scratch, "gate-1") };
			const held = callTool("tok", "hold", call);
			held.catch(() => {});
			await until("the server to hold the call", () => existsSync(call.held) && readFileSync(call.held, "utf8") !== "");
			await servers.setVariable("tok", " SERVER_TOKEN ", TOKEN);
			const now = await seen();
			assert.notEqual(now.pid, first!.pid, "setting a variable starts the server again");
			assert.equal(now.env.SERVER_TOKEN, TOKEN, "and the new copy gets it");
			assert.equal(envOf(now.pid).SERVER_TOKEN, TOKEN, "from the moment it starts");
			assert.ok(await answers(first!.pid), "the copy the call is running on is left running");
			writeFileSync(call.gate, "");
			assert.equal(await held, `held by ${first!.pid}`, "and the call finishes there");
			await until("the replaced copy to stop once its call is done", () => gone(first!.pid));
			step("setting a server's variable starts it again with it, without cutting off a call running on it");

			assert.deepEqual(server("tok").variables, [{ name: "SERVER_TOKEN", set: true }], "the server's settings list the name, and that it has a value");
			assert.ok(!JSON.stringify(servers.list()).includes(TOKEN), "the app is never sent a value");
			assert.deepEqual(saved().variables, [{ name: "SERVER_TOKEN", set: true }], "mcp.json holds the name");
			assert.deepEqual(holding(home, TOKEN), [], "but no file in the data folder holds the value");
			assert.ok(keychain(serverVariablesAccount("tok")).stdout.includes(TOKEN), "which is in the Keychain, under the engine's service");
			step("a server's variable's value is in the Keychain, and only its name in mcp.json");

			for (const name of ["PATH", "PI2_SCRATCH", "BASH_ENV", "DYLD_INSERT_LIBRARIES", "NOT-A-NAME"]) {
				await assert.rejects(servers.setVariable("tok", name, "x"), (error: Error) => error.message === refusal(name), `${name} is refused, saying why`);
			}
			await assert.rejects(servers.setVariable("tok", "OK_NAME", "a\0b"), /NUL/);
			await assert.rejects(servers.setVariable("web", "OK_NAME", "x"), /Only a server pi² runs as a program has variables/);
			await assert.rejects(servers.setVariable("nope", "OK_NAME", "x"), /Unknown server: nope/);
			assert.deepEqual(server("tok").variables, [{ name: "SERVER_TOKEN", set: true }], "nothing refused was kept");
			step("the names an agent's variables may not have are refused for a server too, saying why");

			await servers.setVariable("tok", "SERVER_TOKEN", `${TOKEN}-new`);
			await servers.setVariable("tok", "SPACED", "two words and 'quotes'");
			let env = (await seen()).env;
			assert.equal(env.SERVER_TOKEN, `${TOKEN}-new`, "a value replaced counts from the next start");
			assert.equal(env.SPACED, "two words and 'quotes'", "each value is given as it was set");
			await servers.removeVariable("tok", "SPACED");
			env = (await seen()).env;
			assert.equal(env.SPACED, undefined, "a variable removed is no longer given");
			assert.ok(!keychain(serverVariablesAccount("tok")).stdout.includes("two words"), "and its value is gone from the Keychain");
			assert.deepEqual(server("tok").variables, [{ name: "SERVER_TOKEN", set: true }]);
			step("a server's variable can be replaced, and removed with its value");

			await servers.save({ id: "tok", name: "Tok again", transport: "stdio", command: process.execPath, args: serverConfig("tok", "Tok").args });
			assert.deepEqual(server("tok").variables, [{ name: "SERVER_TOKEN", set: true }], "saving the server's other settings keeps its variables");
			assert.equal((await seen()).env.SERVER_TOKEN, `${TOKEN}-new`);
			step("saving a server's other settings keeps its variables");

			// A value the Keychain does not hold: shown as not set once the engine starts again. The rest are kept with the stamp
			// the server's row in mcp.json names (docs/mcp.md, A write that lands late), so they are still its own (#1747).
			await servers.setVariable("tok", "GONE", "soon");
			await servers.stop();
			const stamp: unknown = saved().variablesBinding;
			assert.ok(typeof stamp === "string", "the server's row names the stamp of its values");
			await new VariableValues(new KeychainObjects(SERVICE)).writeStamped(serverVariablesAccount("tok"), { SERVER_TOKEN: `${TOKEN}-new` }, stamp, "the values");
			servers = open();
			servers.log = (...parts) => void logged.push(parts.join(" "));
			await servers.start();
			assert.equal(server("tok").status, "connected", server("tok").error ?? "");
			assert.deepEqual(server("tok").variables, [{ name: "SERVER_TOKEN", set: true }, { name: "GONE", set: false }], "a value the Keychain lacks shows as not set");
			assert.deepEqual(saved().variables, [{ name: "SERVER_TOKEN", set: true }, { name: "GONE", set: false }], "in mcp.json too");
			assert.ok(logged.includes("MCP server Tok again: some of its variables had no value in the Keychain, and are shown as not set"), logged.join("\n"));
			env = (await seen()).env;
			assert.equal(env.SERVER_TOKEN, `${TOKEN}-new`);
			assert.equal(env.GONE, undefined);
			step("a variable whose value the Keychain lacks is shown as not set when the engine starts");

			/** A Keychain in memory, for `VariableValues`, and the items it holds. */
			const inMemory = () => {
				const items = new Map<string, object>();
				const objects: VariableObjects = {
					read: async (of) => structuredClone(items.get(of)) as Record<string, unknown> | undefined,
					write: async (of, value) => void items.set(of, structuredClone(value)),
					delete: async (of) => void items.delete(of),
					exclusive: (_of, change) => change(),
				};
				return { items, objects };
			};
			// The same value missing, but the rest kept with no stamp, changed under their stamp, or with another save's: they
			// may be another program's, so none is given and nothing kept is changed (#1747). Kept in memory, not in the
			// Keychain, and the server is off until its values are refused, so nothing is started. `own` is the control: with
			// the row's stamp the same store loses only the missing one.
			for (const how of ["own", "unstamped", "altered", "another"] as const) {
				const folder = join(scratch, `kept-${how}`);
				mkdirSync(folder);
				const account = serverVariablesAccount("kept");
				const { items, objects } = inMemory();
				const openKept = () => new McpServers(folder, credentials as never, new VariableValues(objects));
				const program = { name: "Kept", transport: "stdio", command: process.execPath, args: [serverPath, `kept-${how}`, startsFile, scratch] };
				let kept = openKept();
				try {
					const { id } = await kept.save({ ...program, enabled: false, variables: [{ name: "SERVER_TOKEN", value: "first value" }, { name: "GONE", value: "soon" }] });
					assert.equal(id, "kept");
					await kept.stop();
					const [row] = JSON.parse(readFileSync(join(folder, "mcp.json"), "utf8")) as { variablesBinding: string }[];
					const rest = { SERVER_TOKEN: "first value" };
					if (how === "unstamped") await objects.write(account, rest);
					else await new VariableValues(objects).writeStamped(account, rest, how === "another" ? randomUUID() : row!.variablesBinding, "the values");
					if (how === "altered") items.set(account, { ...items.get(account), SERVER_TOKEN: "another value" });
					const before = structuredClone(items.get(account));
					kept = openKept();
					await kept.start();
					const shown = () => kept.list().find((s) => s.id === "kept")!;
					assert.deepEqual(shown().variables, [{ name: "SERVER_TOKEN", set: how === "own" }, { name: "GONE", set: false }], how);
					assert.equal(shown().variablesUnconfirmed, how === "own" ? undefined : true, how);
					if (how !== "own") {
						await kept.save({ ...program, id, enabled: true });
						assert.equal(shown().status, "error", how);
						assert.match(shown().error ?? "", /^It was not started, since pi² cannot tell its variables' values were set for this program/, how);
					}
					assert.deepEqual(starts(`kept-${how}`), [], `${how}: nothing was started`);
					assert.deepEqual(items.get(account), before, `${how}: what is kept stays as it was`);
				} finally {
					await kept.stop();
				}
			}
			step("values kept without the stamp of the server's row are not given to it, and stay kept");

			// A row from before there were stamps, which names none. `genuine` is the control: values with no stamp either, as an
			// earlier pi² kept them, are its own. Values whose stamp is there but damaged are not, whatever the damage, and no
			// start, restore, removal or value set again makes them so (#1747). In memory too, never in the Keychain.
			{
				const MARKER = "!pi2-variable-generation";
				const account = serverVariablesAccount("old");
				const values = { OLD_FIRST: "first old", OLD_SECOND: "second old" };
				const stamped = inMemory(), stampedWith = randomUUID();
				await new VariableValues(stamped.objects).writeStamped(account, values, stampedWith, "the values");
				const sealed = stamped.items.get(account) as Record<string, unknown>;
				const [, seal] = sealed[MARKER] as [string, string];
				const kinds: [string, Record<string, unknown>][] = [
					["genuine", { ...values }],
					["altered", { ...sealed, OLD_FIRST: "another value" }],
					["null", { ...values, [MARKER]: null }],
					["text", { ...values, [MARKER]: stampedWith }],
					["short", { ...values, [MARKER]: [stampedWith] }],
					["long", { ...values, [MARKER]: [stampedWith, seal, seal] }],
					["misnamed", { ...values, [MARKER]: ["not-an-id", seal] }],
					["unsealed", { ...values, [MARKER]: [stampedWith, "not the seal"] }],
				];
				const both = (set: boolean) => [{ name: "OLD_FIRST", set }, { name: "OLD_SECOND", set }];
				const oldServer = (label: string, item: object) => {
					const folder = join(scratch, `old-${label}`), file = join(folder, "mcp.json");
					const { items, objects } = inMemory();
					const program = { id: "old", name: "Old", transport: "stdio", command: process.execPath, args: [serverPath, `old-${label}`, startsFile, scratch] };
					const written = JSON.stringify([{ ...program, variables: both(true), enabled: false }]);
					mkdirSync(folder);
					writeFileSync(file, written);
					items.set(account, structuredClone(item));
					return {
						program, file, written, objects,
						open: () => new McpServers(folder, credentials as never, new VariableValues(objects)),
						item: () => items.get(account) as Record<string, unknown>,
						row: () => (JSON.parse(readFileSync(file, "utf8")) as { variables?: object[]; variablesBinding?: string; variablesUnconfirmed?: true }[])[0]!,
						starts: () => starts(`old-${label}`),
					};
				};
				/** Runs `use` on the servers of `old` as an engine starting now would hold them, then stops them. */
				const using = async (old: ReturnType<typeof oldServer>, use: (servers: McpServers) => Promise<void>) => {
					const servers = old.open();
					try {
						await use(servers);
					} finally {
						await servers.stop();
					}
				};
				for (const [how, item] of kinds) {
					const genuine = how === "genuine";

					// Restored over the same row, which marks nothing by itself, then started and switched on.
					const restored = oldServer(`restored-${how}`, item);
					const read = await new VariableValues(restored.objects).readItem(account);
					assert.deepEqual([read.generation, read.damaged], [undefined, genuine ? undefined : true], `${how}: a damaged stamp is told from none`);
					const text = guardRestoredMcp(restored.written, restored.written, () => false);
					assert.equal(text, restored.written, how);
					writeFileSync(restored.file, text!);
					await using(restored, async (servers) => {
						await servers.start();
						assert.deepEqual(servers.list()[0]!.variables, both(genuine), how);
						assert.equal(servers.list()[0]!.variablesUnconfirmed, genuine ? undefined : true, how);
						await servers.save({ ...restored.program, enabled: true });
						if (genuine) {
							assert.equal(servers.list()[0]!.status, "connected", servers.list()[0]!.error ?? "");
							const env = envOf(restored.starts()[0]!.pid);
							assert.deepEqual([env.OLD_FIRST, env.OLD_SECOND], ["first old", "second old"], "values from before there were stamps are given");
						} else {
							assert.equal(servers.list()[0]!.status, "error", how);
							assert.match(servers.list()[0]!.error ?? "", /^It was not started, since pi² cannot tell its variables' values were set for this program/, how);
							assert.deepEqual(restored.starts(), [], `${how}: nothing was started`);
							const [older] = JSON.parse(guardRestoredMcp(readFileSync(restored.file, "utf8"), restored.written, () => false)!);
							assert.equal(older.variablesUnconfirmed, true, `${how}: an unmarked backup restored does not take the mark off`);
						}
					});
					assert.equal(restored.row().variablesUnconfirmed, genuine ? undefined : true, how);
					assert.equal(restored.row().variablesBinding, undefined, `${how}: the row takes no stamp`);
					assert.deepEqual(restored.item(), item, `${how}: what is kept stays as it was`);

					// One removed before a start has marked the row: the row takes the stamp the other is then kept with only if it was its own.
					const cut = oldServer(`cut-${how}`, item);
					await using(cut, (servers) => servers.removeVariable("old", "OLD_SECOND"));
					assert.deepEqual([cut.item().OLD_FIRST, cut.item().OLD_SECOND], [item.OLD_FIRST, undefined], `${how}: only the one removed goes`);
					assert.equal(cut.row().variablesBinding, genuine ? (cut.item()[MARKER] as string[])[0] : undefined, how);
					await using(cut, async (servers) => {
						await servers.start();
						assert.deepEqual(servers.list()[0]!.variables, [{ name: "OLD_FIRST", set: genuine }], how);
						assert.equal(servers.list()[0]!.variablesUnconfirmed, genuine ? undefined : true, how);
					});

					// One set again before a start has marked the row: it alone is given, and the other stays kept and listed as not set.
					const again = oldServer(`again-${how}`, item);
					await using(again, (servers) => servers.setVariable("old", "OLD_FIRST", "first again"));
					assert.deepEqual([again.item().OLD_FIRST, again.item().OLD_SECOND], ["first again", "second old"], how);
					assert.deepEqual(again.row().variables, [{ name: "OLD_FIRST", set: true }, { name: "OLD_SECOND", set: genuine }], how);
					await using(again, async (servers) => {
						await servers.start();
						await servers.save({ ...again.program, enabled: true });
						assert.equal(servers.list()[0]!.status, "connected", servers.list()[0]!.error ?? "");
						const env = envOf(again.starts()[0]!.pid);
						assert.deepEqual([env.OLD_FIRST, env.OLD_SECOND], ["first again", genuine ? "second old" : undefined], how);
					});
					// The backup from before, which lists both, does not give the other back either.
					writeFileSync(again.file, guardRestoredMcp(readFileSync(again.file, "utf8"), again.written, () => false)!);
					await using(again, async (servers) => {
						await servers.start();
						assert.deepEqual(servers.list()[0]!.variables, both(genuine), how);
						assert.equal(servers.list()[0]!.variablesUnconfirmed, genuine ? undefined : true, how);
					});
				}
			}
			step("values whose stamp is damaged are never taken for ones from before there were stamps, which are still given");

			const last = (await seen()).pid;
			await servers.remove("tok");
			assert.equal(keychain(serverVariablesAccount("tok")).status, 44, "removing a server removes its values from the Keychain");
			await until("the removed server to stop", () => gone(last));
			step("removing a server removes its values from the Keychain");

			// Added with its variables (#298): checked first, kept in the Keychain, and the server started once, with them.
			const adding = { name: "Added", transport: "stdio", command: process.execPath, args: [serverPath, "added", startsFile, scratch] };
			const ADDED = `added-${randomUUID()}`;
			await assert.rejects(servers.save({ ...adding, variables: [{ name: "PATH", value: "x" }] }), (error: Error) => error.message === refusal("PATH"));
			await assert.rejects(servers.save({ ...adding, variables: [{ name: "A", value: "1" }, { name: " A ", value: "2" }] }), /A is given twice/);
			await assert.rejects(servers.save({ ...adding, variables: [{ name: "A", value: "a\0b" }] }), /NUL/);
			await assert.rejects(servers.save({ name: "Remote", transport: "http", url: "https://mcp.example.invalid/mcp", variables: [{ name: "A", value: "1" }] }), /Only a server pi² runs as a program/);
			await assert.rejects(servers.save({ ...adding, id: "web", variables: [{ name: "A", value: "1" }] }), /Variables…/);
			assert.equal(server("added"), undefined, "nothing refused was added");
			assert.deepEqual(starts("added"), [], "or started");
			const { id: addedId } = await servers.save({ ...adding, variables: [{ name: "SERVER_TOKEN", value: ADDED }, { name: "OTHER", value: "two words" }] });
			assert.equal(addedId, "added");
			assert.equal(server("added").status, "connected", server("added").error ?? "");
			const addedStarts = starts("added");
			assert.equal(addedStarts.length, 1, "the server is started once");
			assert.equal(envOf(addedStarts[0]!.pid).SERVER_TOKEN, ADDED, "with its variables from the first start");
			assert.equal(envOf(addedStarts[0]!.pid).OTHER, "two words");
			assert.deepEqual(server("added").variables, [{ name: "SERVER_TOKEN", set: true }, { name: "OTHER", set: true }]);
			const addedSaved = JSON.parse(readFileSync(join(home, "mcp.json"), "utf8")).find((config: { id: string }) => config.id === "added");
			assert.deepEqual(addedSaved.variables, [{ name: "SERVER_TOKEN", set: true }, { name: "OTHER", set: true }], "mcp.json holds the names");
			assert.deepEqual(holding(home, ADDED), [], "and no file in the data folder the value");
			assert.ok(keychain(serverVariablesAccount("added")).stdout.includes(ADDED), "which is in the Keychain");
			await servers.remove("added");
			assert.equal(keychain(serverVariablesAccount("added")).status, 44);
			step("a server can be added with its variables, which it is started with from the first start");
		} finally {
			await servers.stop();
		}
	}

	// ---- A real engine, driven as the app drives it

	const home = join(scratch, "home");
	mkdirSync(home);
	writeFileSync(join(home, "mcp.json"), JSON.stringify([serverConfig("e", "E")]));
	const engine = spawn(process.execPath, [main], {
		env: { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: SERVICE, PI2_LOGIN_SHELL: "off", PI2_DEMO_TOKENS_PER_SECOND: "1000" },
		stdio: ["ignore", "ignore", "inherit"],
	});
	engines.push(engine);
	const client = await EngineClient.connect(engine, home);
	const server = () => (client.events.mcp?.servers ?? []).find((s: { id: string }) => s.id === "e");
	await client.until("the server to connect", () => server()?.status === "connected");
	const TOKEN = `token-${randomUUID()}`;
	await client.call("mcp.setVariable", { id: "e", name: "E_TOKEN", value: TOKEN });
	await assert.rejects(client.call("mcp.setVariable", { id: "e", name: "PI2_HOME", value: "x" }), (error: Error) => error.message === refusal("PI2_HOME"));
	await client.until("the server to start again", () => server()?.status === "connected" && starts("e").length === 2);
	assert.equal(envOf(starts("e")[1]!.pid).E_TOKEN, TOKEN, "the server started again gets the variable");
	assert.deepEqual(server().variables, [{ name: "E_TOKEN", set: true }], "the app is sent the name");
	assert.ok(!JSON.stringify(client.events.mcp).includes(TOKEN), "never the value");
	const { path: backupPath } = await client.call("backup.create", { directory: scratch });
	assert.deepEqual(holding(home, TOKEN), [], "no file in the data folder holds the value");
	assert.deepEqual(holding(backupPath, TOKEN), [], "nor does a backup");
	assert.ok(holding(backupPath, "E_TOKEN").length > 0, "which does hold the name");
	await client.call("mcp.removeVariable", { id: "e", name: "E_TOKEN" });
	await client.until("the server to start again without it", () => server()?.status === "connected" && starts("e").length === 3);
	assert.equal(envOf(starts("e")[2]!.pid).E_TOKEN, undefined);
	assert.equal(keychain(serverVariablesAccount("e")).status, 44, "the last value removed takes the Keychain item with it");
	await client.call("mcp.setVariable", { id: "e", name: "E_TOKEN", value: TOKEN });
	await client.call("mcp.delete", { id: "e" });
	assert.equal(keychain(serverVariablesAccount("e")).status, 44, "removing the server in the app removes its values");
	step("the app sets and removes a server's variables, is sent only their names, and a backup holds no value");

	client.close();
	await stop(engine);
} finally {
	for (const engine of engines) await stop(engine);
	const reached = socketPathFor(join(scratch, "home"));
	if (reached !== join(scratch, "home", "engine.sock")) rmSync(join(reached, ".."), { force: true });
	// Every stand-in this run started, held calls and failed checks too, asked to end, never signalled.
	await standDown();
	for (const name of ["tok", "e"]) {
		// Whatever was left in this run's Keychain service, should a check have failed before it was removed.
		const account = serverVariablesAccount(name);
		spawnSync("/usr/bin/security", ["delete-generic-password", "-s", SERVICE, "-a", account]);
		for (let i = 0; i < 4; i++) spawnSync("/usr/bin/security", ["delete-generic-password", "-s", SERVICE, "-a", `${account}:${i}`]);
	}
	rmSync(scratch, { recursive: true, force: true });
}

console.log("mcpvariables: ok (an MCP server's own variables)");
