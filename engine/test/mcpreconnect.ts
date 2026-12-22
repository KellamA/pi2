// What happens to a tool call running on an MCP server when the person reconnects, edits, removes or switches off that
// server (issue #138). Reconnect and an edit start the new copy beside the one running, which finishes its calls and
// then stops; remove and switch off stop every copy at once, and the call is told why; a replaced copy whose call never
// ends is stopped after a while all the same.
//
// The test MCP server says in a file each time it starts, can be held before it answers `initialize` (while a file is
// there), and has a tool that answers only once a file is there: nothing here is timed, except the bound on how long a
// replaced copy may run, which is what one check is about. Each copy holds a connection to this test for as long as its
// process runs, which is how the test tells that a copy has stopped (#1780): never by its process number, which the
// system may have given to another process by then.

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, createServer as createNetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restoreBackup } from "../src/backup.ts";
import { guardRestoredMcp, McpServers } from "../src/mcp.ts";
import { socketPathFor } from "../src/socket.ts";
import { VariableValues } from "../src/variables.ts";
import { awakeStandIn, EngineClient, standInApp, stop, testKeychain, until } from "./patience.ts";

// This process's whole environment, named here rather than inherited (#1747). The McpServers made below start their
// programs (the test server, the recorder) with it, as the engine does with its own, so a key, token, proxy, Node
// option or other setting of the shell that ran the test would otherwise reach them, and a program that records its
// variables could write one down where a check expects a value withheld. Only names it needs are kept, each named here
// and none looked for: HOME, the real one, through which patience.ts's cleanup finds the test Keychain service; PATH the
// system's own; TMPDIR the temporary folder this test uses, as tmpdir() names it, set even when the shell set none;
// PI2_RUN, when set, so that what started the test can still stop what it leaves; and the stand-ins patience.ts gave.
const ambient = process.env;
process.env = Object.fromEntries(
	Object.entries({
		HOME: ambient.HOME,
		PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
		TMPDIR: tmpdir(),
		PI2_RUN: ambient.PI2_RUN,
		PI2_AWAKE_PROGRAM: ambient.PI2_AWAKE_PROGRAM,
		PI2_AWAKE_POWER: ambient.PI2_AWAKE_POWER,
	}).filter(([, value]) => value !== undefined),
);
/**
 * A synthetic variable put in the environment the test was started with, after this process's own was named: the
 * recorder below writes down whether a program it stands for was given it, which would be one that inherited that
 * environment. Its value is made here, so no real variable is read or written for the check.
 */
const AMBIENT_CANARY = "MCPRECONNECT_AMBIENT_CANARY";
ambient[AMBIENT_CANARY] = `ambient ${randomBytes(8).toString("hex")}`;
assert.ok(ambient[AMBIENT_CANARY] !== undefined && !(AMBIENT_CANARY in process.env), "the canary is in the environment the test was started with alone");
/** Checks that the recorder below wrote down some start in `file`, and none given the canary. */
function noAmbient(file: string): void {
	const recorded = readFileSync(file, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { env: Record<string, string> });
	assert.ok(recorded.length > 0, `the recorder wrote down no start in ${file}`);
	assert.ok(recorded.every((start) => !(AMBIENT_CANARY in start.env)), "a program was given a variable of the environment the test was started with");
}

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi2-mcpreconnect-")));
const main = join(import.meta.dirname, "..", "src", "main.ts");
const engines: ChildProcess[] = [];
/** Every server process started, from the file the servers write: name and process number, as a label only. */
const startsFile = join(scratch, "starts");

function step(name: string): void {
	console.log(`ok  ${name}`);
}
/**
 * The values of MCP servers' variables, kept in memory (#1747). Every McpServers made in this process is given this or a
 * stand-in of its own, even one with no variables to read: the default keeps them in the Keychain service this process
 * names, which with no PI2_KEYCHAIN_SERVICE set is the person's own. `kept` holds the values alone, by account; the stamp
 * each write gives them is kept beside it. `onRead` is told of each read, and `onWrite` of each value about to change,
 * which it can hold or refuse.
 */
function valuesInMemory(kept = new Map<string, Record<string, string>>(), onRead?: (account: string) => void, onWrite?: (name: string) => Promise<void> | void) {
	const stamps = new Map<string, string>();
	return {
		readItem: async (account: string) => {
			onRead?.(account);
			return { values: { ...kept.get(account) }, generation: stamps.get(account) };
		},
		writeStamped: async (account: string, values: Record<string, string>, generation: string) => {
			for (const name of Object.keys(values)) if (values[name] !== kept.get(account)?.[name]) await onWrite?.(name);
			kept.set(account, { ...values });
			stamps.set(account, generation);
		},
		forget: async (account: string) => {
			kept.delete(account);
			stamps.delete(account);
		},
	};
}
/**
 * Each test server's connection to this test, under the process number it gives, which is a label here and is never
 * signalled. The connection is open for as long as that process runs, however it ends, so a closed one is a copy that
 * has stopped; and closing it from here ends that copy (below), so none can outlive the test.
 */
const lives = new Map<number, { socket: Socket; open: boolean }>();
/** Said first by each test server, so that a connection from anything else is never taken for one. */
const livesToken = randomBytes(16).toString("hex");
const livesServer = createNetServer((socket) => {
	// Neither it nor the listener keeps this process running: a failed check ends the test whatever is still open.
	socket.unref();
	socket.setEncoding("utf8");
	socket.on("error", () => {});
	let first = "";
	const greeted = (chunk: string) => {
		first += chunk;
		const end = first.indexOf("\n");
		if (end === -1) return;
		socket.off("data", greeted);
		const [token, pid] = first.slice(0, end).split(" ");
		if (token !== livesToken || !/^\d+$/.test(pid ?? "")) return void socket.destroy();
		const live = { socket, open: true };
		lives.set(Number(pid), live);
		socket.on("close", () => {
			live.open = false;
		});
		// Only once it is known here does the server say in the starts file that it started, and answer anything: every
		// copy a check can name is one whose connection is in `lives`.
		socket.write("\n");
	};
	socket.on("data", greeted);
}).unref();
const livesPort = (): number => (livesServer.address() as AddressInfo).port;
/** Whether the test server that gave this process number is still running: whether its connection is still open. */
const alive = (pid: number): boolean => {
	const live = lives.get(pid);
	if (live === undefined) throw new Error(`No test server that gave the process number ${pid} has connected to this test`);
	return live.open;
};
function starts(name?: string): { name: string; pid: number }[] {
	const lines = existsSync(startsFile) ? readFileSync(startsFile, "utf8").split("\n").filter((line) => line !== "") : [];
	return lines.map((line) => line.split(" ")).map(([server, pid]) => ({ name: server!, pid: Number(pid) })).filter((start) => name === undefined || start.name === name);
}

// The test server. `node server.mjs <name> <starts file> <slow file> <port> <token>`: connects to this test on
// 127.0.0.1 and, once the test has its connection, says it started; answers `initialize` only while the slow file is not
// there, then answers `env` with its process number, and `hold` once the file named in its arguments is there (saying
// first, in the file `held`, that it holds). It ends as soon as its stdin closes, even while it holds a call or before it
// has answered `initialize`: when what started it closes the connection, or exits however it ends. It ends as soon as its
// connection to this test closes too, so that it never outlives the test, whatever holds its stdin.
const serverPath = join(scratch, "server.mjs");
writeFileSync(
	serverPath,
	`
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { createInterface } from "node:readline";
const [name, startsFile, slowFile, port, token] = process.argv.slice(2);
const lives = connect(Number(port), "127.0.0.1");
lives.on("error", () => process.exit(1)).on("close", () => process.exit(0));
lives.write(token + " " + process.pid + "\\n");
const known = new Promise((resolve) => lives.once("data", resolve));
known.then(() => appendFileSync(startsFile, name + " " + process.pid + "\\n"));
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
const text = (id, value) => reply(id, { content: [{ type: "text", text: value }] });
const when = (ready, then) => {
	if (ready()) return then();
	const wait = setInterval(() => {
		if (!ready()) return;
		clearInterval(wait);
		then();
	}, 25);
};
const schema = { type: "object", properties: { gate: { type: "string" }, held: { type: "string" } } };
createInterface({ input: process.stdin }).on("line", (line) => void known.then(() => {
	const message = JSON.parse(line);
	if (message.method === "initialize") when(() => !existsSync(slowFile), () => reply(message.id, { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: "1" } }));
	else if (message.method === "tools/list") reply(message.id, { tools: [
		{ name: "env", description: "Say which process this is", inputSchema: schema, annotations: { readOnlyHint: true } },
		{ name: "hold", description: "Answer once a file is there", inputSchema: schema, annotations: { readOnlyHint: true } },
	] });
	else if (message.method === "tools/call" && message.params.name === "env") text(message.id, String(process.pid));
	else if (message.method === "tools/call") {
		writeFileSync(message.params.arguments.held, String(process.pid));
		when(() => existsSync(message.params.arguments.gate), () => text(message.id, "held by " + process.pid));
	}
	else if (message.id !== undefined) reply(message.id, {});
})).on("close", () => process.exit(0));
`,
);

const slow = (name: string) => join(scratch, `slow-${name}`);
const serverConfig = (id: string, name: string) => ({ id, name, transport: "stdio", command: process.execPath, args: [serverPath, id, startsFile, slow(id), String(livesPort()), livesToken], enabled: true });
let holds = 0;
/** Files for one held call: where the server says it holds it, and the file that lets it answer. */
function hold(): { held: string; gate: string } {
	holds++;
	return { held: join(scratch, `held-${holds}`), gate: join(scratch, `gate-${holds}`) };
}
const holding = (held: string) => until("the server to hold the call", () => existsSync(held) && readFileSync(held, "utf8") !== "" && Number(readFileSync(held, "utf8")));
/** Where the engine's barrier (below) refused a connection off loopback. */
const refusedLog = join(scratch, "refused-off-loopback.log");
function refusedOffLoopback(): string[] {
	return existsSync(refusedLog) ? readFileSync(refusedLog, "utf8").split("\n").filter((line) => line !== "") : [];
}

try {
	await new Promise<void>((resolve, reject) => {
		livesServer.once("error", reject);
		livesServer.listen(0, "127.0.0.1", () => resolve());
	});
	// ---- A restored backup's servers, and the tokens the Keychain keeps under their ids (#1747)
	//
	// Settings made up here, a credential store kept in memory, and an address nothing answers on (port 1): what is checked
	// is which tokens are read, and so could be sent, not what a server does with one.

	{
		const url = (path: string) => `http://127.0.0.1:1/${path}`;
		const http = (id: string, path: string, more: object = {}) => ({ id, name: id.toUpperCase(), transport: "http", url: url(path), enabled: true, ...more });
		const program = (id: string) => ({ id, name: id.toUpperCase(), transport: "stdio", command: "/usr/bin/false", args: [], enabled: false });
		const text = (entries: unknown) => JSON.stringify(entries, null, "\t");
		const marks = (written: string | undefined) => (JSON.parse(written!) as { id?: unknown; tokenUnconfirmed?: true }[]).map((entry) => `${String(entry.id)}${entry.tokenUnconfirmed === true ? " marked" : ""}`);

		const current = [
			http("same", "same"),
			http("moved", "now"),
			http("twice", "twice"),
			http("twice", "other"),
			program("kind"),
			program("prog"),
			http("held", "held", { tokenUnconfirmed: true }),
			// In each other's places in the backup, with each other's addresses: matching by place would pass them.
			http("left", "left"),
			http("right", "right"),
			http("keyless", "keyless"),
		];
		const backup = [
			http("keyless", "keyless"),
			http("left", "right"),
			http("right", "left"),
			http("moved", "before"),
			http("gone", "gone"),
			http("twice", "twice"),
			http("pair", "pair"),
			http("pair", "pair"),
			http("kind", "kind"),
			program("prog"),
			http("held", "held"),
			http("same", "same"),
			{ name: "No id", transport: "http", url: url("none"), enabled: false },
			"not a server",
		];
		const guarded = guardRestoredMcp(text(current), text(backup));
		assert.deepEqual(marks(guarded), [
			"keyless",
			"left marked",
			"right marked",
			"moved marked",
			"gone marked",
			"twice marked",
			"pair marked",
			"pair marked",
			"kind marked",
			"prog",
			"held marked",
			"same",
			"undefined marked",
			"undefined",
		]);
		const restoredEntries = JSON.parse(guarded!) as object[];
		assert.deepEqual(restoredEntries.map((entry) => typeof entry === "object" ? { ...entry, tokenUnconfirmed: undefined } : entry), backup.map((entry) => typeof entry === "object" ? { ...entry, tokenUnconfirmed: undefined } : entry), "nothing but the mark changes");
		assert.equal(guardRestoredMcp(text(current), undefined), undefined, "a backup with no servers has none to write");
		for (const missing of [undefined, "not json", "{}"]) {
			assert.ok(marks(guardRestoredMcp(missing, text([http("same", "same"), program("prog")]))).every((mark) => mark.endsWith(" marked")), `a data folder whose mcp.json is ${String(missing)} vouches for nothing`);
		}
		const unchanged = text([http("same", "same"), program("prog")]);
		assert.equal(guardRestoredMcp(text(current), unchanged), unchanged, "a backup with nothing to mark is written as it is");
		for (const odd of ["not json", "{}"]) assert.equal(guardRestoredMcp(text(current), odd), odd);
		// Restored again, over what the first restore wrote, from the same backup or a later one with the old address: the marks stay.
		assert.deepEqual(marks(guardRestoredMcp(guarded, text(backup))), marks(guarded));
		assert.deepEqual(marks(guardRestoredMcp(guarded, text([http("moved", "before"), http("same", "same")]))), ["moved marked", "same"]);
		assert.deepEqual(marks(guardRestoredMcp(guarded, text([http("moved", "now")]))), ["moved marked"], "even back at the address the token was saved for");
		step("a restored backup's servers are marked unless the data folder had each one's id once, at the same address, unmarked");

		const home = join(scratch, "restored");
		mkdirSync(home);
		// The same restore, less the entries that are not servers, which the engine does not read as any.
		writeFileSync(join(home, "mcp.json"), guardRestoredMcp(text(current), text(backup.filter((entry) => typeof entry === "object" && "id" in entry)))!);
		// Tokens listed for every id but the keyless one, and one for an id no server has, left by a server removed.
		const listed = new Set(["same", "left", "right", "moved", "gone", "twice", "pair", "kind", "held", "fresh"]);
		const reads: string[] = [];
		const written: string[] = [];
		let refuseWrite = false;
		const saved = new Map<string, unknown>();
		const credentials = {
			list: async () => [...listed].map((id) => ({ providerId: `mcp-${id}`, type: "api_key" })),
			read: async (id: string) => (reads.push(id), saved.get(id) ?? { type: "api_key", key: `token of ${id}` }),
			modify: async (id: string, change: (current: unknown) => Promise<unknown>) => {
				if (refuseWrite) throw new Error("The Keychain refused the write.");
				written.push(id);
				const token = await change(undefined);
				saved.set(id, token);
				return token;
			},
			delete: async () => {},
		};
		const stored = () => marks(readFileSync(join(home, "mcp.json"), "utf8"));
		const values = valuesInMemory();
		const started = async () => {
			const servers = new McpServers(home, credentials as never, values as never);
			await servers.start();
			return servers;
		};
		let servers = await started();
		try {
			const server = (id: string) => servers.list().find((s) => s.id === id)!;
			assert.deepEqual(reads, ["mcp-same"], "only the token of the server restored unchanged is read");
			assert.equal(server("same").hasToken, true);
			for (const id of ["moved", "gone", "held", "left"]) {
				assert.equal(server(id).hasToken, false);
				assert.equal(server(id).status, "error", "a marked server is still connected, without a token");
				assert.match(server(id).error!, /Its access token was not sent, since pi² cannot tell it was given for this address: save the server with its token again\.$/);
			}
			assert.equal(server("keyless").status, "error", "one with no token is connected as before");
			assert.doesNotMatch(server("keyless").error!, /access token/);
			// The app is told which need their token again: those with one listed, and the marks themselves are not shown.
			for (const id of ["moved", "gone", "held", "left"]) assert.deepEqual([server(id).tokenNeedsEntry, server(id).tokenMayNeedEntry], [true, undefined], id);
			for (const id of ["same", "keyless"]) assert.deepEqual([server(id).tokenNeedsEntry, server(id).tokenMayNeedEntry], [undefined, undefined], id);
			assert.ok(servers.list().every((s) => !["tokenUnconfirmed", "variablesUnconfirmed", "addedWithoutToken"].some((mark) => mark in s)));

			await servers.stop();
			reads.length = 0;
			servers = await started();
			assert.deepEqual(reads, ["mcp-same"], "after a restart too");

			// Saved again without its token, at another address or the same: still marked.
			reads.length = 0;
			await servers.save({ id: "moved", name: "Moved", transport: "http", url: url("now") });
			await servers.reconnect("gone");
			assert.deepEqual(reads, []);
			assert.ok(stored().includes("moved marked"));
			// With its token: the mark goes, and the token is used.
			await servers.save({ id: "moved", name: "Moved", transport: "http", url: url("now"), token: "new" });
			assert.deepEqual([written, reads], [["mcp-moved"], ["mcp-moved"]]);
			assert.ok(stored().includes("moved"));
			assert.equal(server("moved").hasToken, true);
			step("a marked server is sent no token, after a restart too, until it is saved with its token again");

			// A token that could not be saved: the server it was for is marked before the write, and stays so.
			refuseWrite = true;
			reads.length = 0;
			await assert.rejects(servers.save({ id: "same", name: "SAME", transport: "http", url: url("elsewhere"), token: "lost" }), /The Keychain refused the write\./);
			refuseWrite = false;
			assert.ok(stored().includes("same marked"));
			await servers.reconnect("same");
			assert.deepEqual(reads, []);
			// A new server under an id a token is listed for: that token is not its own.
			const fresh = await servers.save({ name: "Fresh", transport: "http", url: url("fresh") });
			assert.deepEqual([fresh.id, fresh.tokenUnconfirmed, reads], ["fresh", true, []]);
			step("a token not saved, or listed for a new server's id, marks the server too");
		} finally {
			await servers.stop();
		}

		// Written by hand, an id stored twice and unmarked: neither address is sent the token.
		writeFileSync(join(home, "mcp.json"), text([http("twice", "twice"), http("twice", "other"), http("same", "same")]));
		reads.length = 0;
		servers = await started();
		await servers.stop();
		assert.deepEqual(reads, ["mcp-same"]);
		step("an id stored twice is sent no token");
	}

	// ---- A restored backup's programs, and the variables' values the Keychain keeps under their ids (#1747)
	//
	// Settings and values made up here and kept in memory, and programs that are not there: what is checked is whose values
	// are read, and so could be given to a program, and nothing is started.

	{
		const missing = join(scratch, "no-such-program");
		const set = (...names: string[]) => names.map((name) => ({ name, set: true }));
		const program = (id: string, more: object = {}) => ({ id, name: id.toUpperCase(), transport: "stdio", command: missing, args: ["--serve", id], enabled: true, variables: set("TOKEN"), ...more });
		const text = (entries: unknown) => JSON.stringify(entries, null, "\t");
		type Entry = { id?: unknown; tokenUnconfirmed?: true; variablesUnconfirmed?: true };
		const marks = (written: string | undefined) =>
			(JSON.parse(written!) as Entry[]).map((entry) => `${String(entry.id)}${entry.variablesUnconfirmed === true ? " variables" : ""}${entry.tokenUnconfirmed === true ? " token" : ""}`);

		const current = [
			program("same"),
			program("argv"),
			program("older"),
			program("names"),
			program("unset"),
			program("plain"),
			program("web"),
			program("twice"),
			program("held", { variablesUnconfirmed: true }),
			program("odd"),
			program("reordered", { variables: set("A", "B") }),
			// Made since, under an id a server of the backup had: the values kept under it may be the older one's.
			program("reused", { variables: undefined }),
		];
		const backup = [
			program("argv", { args: ["--serve", "argv", "--other"] }),
			program("older", { command: join(scratch, "no-such-older-program") }),
			program("names", { variables: set("TOKEN", "EXTRA") }),
			program("unset", { variables: [{ name: "TOKEN", set: false }] }),
			program("plain", { variables: undefined }),
			{ id: "web", name: "WEB", transport: "http", url: "http://127.0.0.1:1/web", enabled: true, variables: set("TOKEN") },
			program("twice"),
			program("twice"),
			program("held"),
			program("new"),
			program("odd", { variables: [{ name: "TOKEN", set: 1 }] }),
			program("reordered", { variables: set("B", "A") }),
			program("reused"),
			program("same"),
		];
		const guarded = guardRestoredMcp(text(current), text(backup));
		assert.deepEqual(marks(guarded), [
			"argv variables",
			"older variables",
			"names variables",
			"unset",
			"plain",
			"web variables token",
			"twice variables token",
			"twice variables token",
			"held variables",
			"new variables token",
			"odd variables",
			"reordered",
			"reused variables",
			"same",
		]);
		const strip = (entry: object) => ({ ...entry, tokenUnconfirmed: undefined, variablesUnconfirmed: undefined });
		assert.deepEqual((JSON.parse(guarded!) as object[]).map(strip), JSON.parse(text(backup)).map(strip), "nothing but the marks changes");
		const unchanged = text([program("same"), program("plain", { variables: undefined }), program("reordered", { variables: set("B", "A") })]);
		assert.equal(guardRestoredMcp(text(current), unchanged), unchanged, "the same programs, arguments and variables are restored as they are");
		assert.deepEqual(marks(guardRestoredMcp(undefined, text([program("same"), program("plain", { variables: undefined })]))), ["same variables token", "plain token"]);
		// Restored again, from the same backup or the data folder's own settings from before: the marks stay.
		assert.deepEqual(marks(guardRestoredMcp(guarded, text(backup))), marks(guarded));
		assert.deepEqual(marks(guardRestoredMcp(guarded, text([program("older"), program("same")]))), ["older variables", "same"], "even back at the program the values were set for");
		step("a restored backup's programs are marked unless the data folder had each one's id once, with the same program, arguments and variables");

		const home = join(scratch, "restored-variables");
		mkdirSync(home);
		writeFileSync(join(home, "mcp.json"), guarded!);
		const account = (id: string) => `mcp-variables/${id}`;
		const kept = new Map(current.map(({ id }) => [account(id), { TOKEN: `value of ${id}`, A: "a", B: "b" }] as [string, Record<string, string>]));
		const reads: string[] = [];
		let refuseSet = false;
		const values = valuesInMemory(kept, (name) => void reads.push(name), () => {
			if (refuseSet) throw new Error("The Keychain refused the value.");
		});
		// An index of the Keychain's tokens that lists none now, as a stale one would.
		const listed = new Set<string>();
		const tokenReads: string[] = [];
		const credentials = {
			list: async () => [...listed].map((id) => ({ providerId: `mcp-${id}`, type: "api_key" })),
			read: async (id: string) => (tokenReads.push(id), { type: "api_key", key: `token of ${id}` }),
			modify: async () => {},
			delete: async () => {},
		};
		const stored = () => marks(readFileSync(join(home, "mcp.json"), "utf8"));
		const readOnce = () => [...new Set(reads)].sort();
		const started = async () => {
			const servers = new McpServers(home, credentials as never, values as never);
			await servers.start();
			return servers;
		};
		const withheld = /It was not started, since pi² cannot tell its variables' values were set for this program and arguments: in Variables…, set again only the ones it needs and remove the ones it does not\.$/;
		let servers = await started();
		try {
			const server = (id: string) => servers.list().find((s) => s.id === id)!;
			assert.deepEqual(readOnce(), [account("reordered"), account("same")], "only the values of programs restored unchanged are read");
			for (const id of ["argv", "older", "names", "twice", "held", "new", "odd", "reused"]) {
				assert.equal(server(id).status, "error");
				assert.match(server(id).error!, withheld, `${id} is not started`);
			}
			for (const id of ["same", "reordered", "unset", "plain"]) assert.doesNotMatch(server(id).error!, withheld, `${id} is started as before`);
			// The app is told which are withheld, and none of their variables is shown as having a value.
			for (const id of ["argv", "older", "twice", "held"]) assert.deepEqual([server(id).variablesUnconfirmed, server(id).variables], [true, [{ name: "TOKEN", set: false }]], id);
			for (const id of ["same", "unset", "plain", "web"]) assert.equal(server(id).variablesUnconfirmed, undefined, id);

			await servers.stop();
			reads.length = 0;
			servers = await started();
			assert.deepEqual(readOnce(), [account("reordered"), account("same")], "after a restart too");
			step("a marked program is not started with the values kept under its id, after a restart too");

			// Saved without values, back at the program the values were set for, and reached at a URL and run as a program again.
			reads.length = 0;
			const older = { id: "older", name: "OLDER", transport: "stdio", command: missing, args: ["--serve", "older"] };
			await servers.save(older);
			await servers.save({ id: "older", name: "OLDER", transport: "http", url: "http://127.0.0.1:1/older" });
			await servers.save(older);
			await servers.reconnect("twice");
			assert.deepEqual(reads, []);
			assert.match(server("older").error!, withheld);
			assert.ok(stored().some((mark) => mark.startsWith("older variables")));

			// A value set again: every value kept under its id goes first, and the mark only once it is set.
			refuseSet = true;
			await assert.rejects(servers.setVariable("older", "TOKEN", "lost"), /The Keychain refused the value\./);
			refuseSet = false;
			assert.ok(stored().some((mark) => mark.startsWith("older variables")), "a value not set leaves the mark");
			// Read once, to write the item whole with the others in it; never to give them.
			assert.deepEqual(reads, [account("older")]);
			reads.length = 0;
			await servers.reconnect("older");
			assert.deepEqual(reads, []);
			assert.deepEqual([server("older").variablesUnconfirmed, server("older").variables], [true, [{ name: "TOKEN", set: false }]]);
			await servers.setVariable("names", "EXTRA", "set again");
			assert.deepEqual(kept.get(account("names")), { TOKEN: "value of names", A: "a", B: "b", EXTRA: "set again" }, "only the value given is written: the others stay kept");
			assert.deepEqual(server("names").variables, [{ name: "TOKEN", set: false }, { name: "EXTRA", set: true }], "and the rest are shown as not set, and not given");
			assert.equal(server("names").variablesUnconfirmed, undefined);
			assert.ok(stored().includes("names"));
			assert.deepEqual(readOnce(), [account("names")]);
			assert.doesNotMatch(server("names").error!, withheld, "it is started with the value set again");
			step("a marked program stays so through edits until a value is set again, which then alone is given");

			// A new server reached at a URL, and one that was run as a program: the Keychain may hold a token for the id that
			// the index does not list now, and a later index, restored, would.
			const hidden = await servers.save({ name: "Hidden", transport: "http", url: "http://127.0.0.1:1/hidden" });
			const plain = await servers.save({ id: "plain", name: "PLAIN", transport: "http", url: "http://127.0.0.1:1/plain" });
			assert.deepEqual([hidden.id, hidden.tokenUnconfirmed, plain.tokenUnconfirmed], ["hidden", true, true]);
			assert.deepEqual([server("hidden").tokenNeedsEntry, server("hidden").tokenMayNeedEntry], [undefined, undefined], "a new server with no token listed, most likely keyless, is not said to need one");
			assert.deepEqual([server("plain").tokenMayNeedEntry, server("web").tokenMayNeedEntry], [undefined, true], "a restored one with none listed may need its token");
			await servers.stop();
			listed.add("hidden").add("plain");
			servers = await started();
			assert.deepEqual(tokenReads, [], "no token is read for them once the index lists one");
			step("a new server at a URL, or one that was a program, is sent no token it was not saved with, whatever the index lists");
		} finally {
			await servers.stop();
		}
	}

	// ---- A restored server at a URL whose token the restored index does not list (#1747)
	//
	// The Keychain stand-in still holds a token under every id, which the index lists none of, and a local stand-in server
	// writes down the authorization each request came with: what is checked is what a server is sent, and what the app is
	// offered to put it right without removing the server.

	{
		const requests: { path: string; authorization: string | undefined }[] = [];
		const site = createServer((request, response) => {
			requests.push({ path: request.url ?? "", authorization: request.headers.authorization });
			request.resume();
			response.writeHead(400).end("not a server");
		});
		await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
		const url = (path: string) => `http://127.0.0.1:${(site.address() as AddressInfo).port}/${path}`;
		const http = (id: string, more: object = {}) => ({ id, name: id.toUpperCase(), transport: "http", url: url(id), enabled: true, ...more });
		const text = (entries: unknown) => JSON.stringify(entries, null, "\t");
		const sent = (id: string) => requests.filter((request) => request.path === `/${id}`).map((request) => request.authorization ?? "none");
		/** Whether server `id` was asked, and only ever with `authorization` ("none" for none). */
		const only = (id: string, authorization: string) => sent(id).length > 0 && sent(id).every((given) => given === authorization);
		const current = [http("moved", { url: url("before") }), http("off", { url: url("before-off") }), http("same")];
		const backup = [http("moved"), http("off", { enabled: false }), http("same"), http("new")];
		const guarded = guardRestoredMcp(text(current), text(backup))!;
		type Entry = { id: string; tokenUnconfirmed?: true; addedWithoutToken?: true };
		assert.deepEqual((JSON.parse(guarded) as Entry[]).map((entry) => [entry.id, entry.tokenUnconfirmed]), [["moved", true], ["off", true], ["same", undefined], ["new", true]]);
		const home = join(scratch, "restored-unlisted");
		mkdirSync(home);
		writeFileSync(join(home, "mcp.json"), guarded);
		const kept = new Map<string, object>(["moved", "off", "same", "new"].map((id) => [`mcp-${id}`, { type: "api_key", key: `kept for ${id}` }]));
		const listed = new Set<string>();
		const reads: string[] = [];
		const credentials = {
			list: async () => [...listed].map((id) => ({ providerId: `mcp-${id}`, type: "api_key" })),
			read: async (id: string) => (reads.push(id), kept.get(id)),
			// As the real store does, a token written is listed in the index from then on.
			modify: async (id: string, change: (current: unknown) => Promise<object>) => {
				const token = await change(undefined);
				kept.set(id, token);
				listed.add(id.slice(4));
				return token;
			},
			delete: async () => {},
		};
		const stored = (id: string) => (JSON.parse(readFileSync(join(home, "mcp.json"), "utf8")) as Entry[]).find((entry) => entry.id === id)!;
		const values = valuesInMemory();
		const started = async () => {
			const servers = new McpServers(home, credentials as never, values as never);
			await servers.start();
			return servers;
		};
		let servers = await started();
		try {
			const server = (id: string) => servers.list().find((s) => s.id === id)!;
			const offered = () => ["moved", "off", "same", "new"].map((id) => [id, server(id).tokenNeedsEntry, server(id).tokenMayNeedEntry, server(id).hasToken]);
			assert.deepEqual(offered(), [
				["moved", undefined, true, false],
				["off", undefined, true, false],
				["same", undefined, undefined, false],
				["new", undefined, true, false],
			]);
			assert.deepEqual([reads, only("moved", "none"), only("same", "none"), only("new", "none"), sent("off")], [[], true, true, true, []], "the token kept is neither read nor sent");
			const before = sent("moved").length;
			assert.ok(servers.list().every((s) => !["tokenUnconfirmed", "addedWithoutToken"].some((mark) => mark in s)));
			await servers.stop();
			servers = await started();
			assert.deepEqual([offered(), reads, only("moved", "none"), sent("moved").length > before], [[
				["moved", undefined, true, false],
				["off", undefined, true, false],
				["same", undefined, undefined, false],
				["new", undefined, true, false],
			], [], true, true], "after a restart too");
			// Saved again without a token: still offered. One the person adds without a token is not, nor once restored.
			await servers.save({ id: "new", name: "NEW", transport: "http", url: url("new") });
			await servers.save({ name: "Added", transport: "http", url: url("added") });
			await servers.save({ id: "added", name: "ADDED", transport: "http", url: url("added") });
			assert.deepEqual([server("new").tokenMayNeedEntry, server("added").tokenMayNeedEntry, reads, only("added", "none")], [true, undefined, [], true]);
			assert.deepEqual([stored("new").addedWithoutToken, stored("added").tokenUnconfirmed, stored("added").addedWithoutToken], [undefined, true, true]);
			const again = readFileSync(join(home, "mcp.json"), "utf8");
			assert.equal(guardRestoredMcp(again, again), again, "restored as it is");
			step("a restored server at a URL with no token listed is sent none, and offered its token in case it needs one");

			// Entered again as Enter Token… sends it, the server on and off: its other settings as they were.
			await servers.save({ id: "moved", name: "MOVED", transport: "http", url: url("moved"), enabled: true, token: "entered" });
			await servers.save({ id: "off", name: "OFF", transport: "http", url: url("off"), enabled: false, token: "entered off" });
			/** The row as stored, less the id its token was saved with, which it must have. */
			const unbound = (id: string) => {
				const { tokenBinding, ...rest } = stored(id) as Entry & { tokenBinding?: string };
				assert.match(tokenBinding ?? "", /^[0-9a-f-]{36}$/);
				return rest;
			};
			assert.deepEqual([unbound("moved"), unbound("off")], [
				{ id: "moved", name: "MOVED", transport: "http", url: url("moved"), enabled: true },
				{ id: "off", name: "OFF", transport: "http", url: url("off"), enabled: false },
			]);
			assert.deepEqual([sent("moved").at(-1), sent("off"), server("off").status], ["Bearer entered", [], "off"]);
			await servers.stop();
			servers = await started();
			assert.deepEqual([...offered(), ["added", server("added").tokenNeedsEntry, server("added").tokenMayNeedEntry, server("added").hasToken]], [
				["moved", undefined, undefined, true],
				["off", undefined, undefined, true],
				["same", undefined, undefined, false],
				["new", undefined, true, false],
				["added", undefined, undefined, false],
			]);
			assert.deepEqual([sent("moved").at(-1), sent("off"), only("new", "none")], ["Bearer entered", [], true]);
			await servers.save({ id: "off", name: "OFF", transport: "http", url: url("off"), enabled: true });
			assert.ok(only("off", "Bearer entered off"), String(sent("off")));
			assert.ok(requests.every((request) => !request.authorization?.includes("kept for")), "no token kept before the restore is ever sent");
			step("a token entered again for a restored server, on or off, is sent to it alone, after a restart too");
		} finally {
			await servers.stop();
			site.closeAllConnections();
			await new Promise((resolve) => site.close(resolve));
		}
	}

	// ---- A server added at a URL without a token, saved with one after a backup, then that backup restored (#1747)
	//
	// Where its row says it was added without a token is the backup's word alone: the data folder has since saved a token
	// under its id, which the Keychain stand-in still holds and the restored index does not list. A local stand-in server
	// writes down the authorization each request came with: what is checked is what the app is offered, what is read of the
	// Keychain, and what is sent.

	{
		const requests: { path: string; authorization: string | undefined }[] = [];
		const site = createServer((request, response) => {
			requests.push({ path: request.url ?? "", authorization: request.headers.authorization });
			request.resume();
			response.writeHead(400).end("not a server");
		});
		await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
		const url = (path: string) => `http://127.0.0.1:${(site.address() as AddressInfo).port}/${path}`;
		const text = (entries: unknown) => JSON.stringify(entries, null, "\t");
		type Entry = { id: string; tokenUnconfirmed?: true; addedWithoutToken?: unknown };
		const flags = (written: string) => (JSON.parse(written) as Entry[]).map((entry) => [entry.id, entry.tokenUnconfirmed, entry.addedWithoutToken]);

		// The guard alone: kept only for the same row on both sides, added without a token, with none saved since.
		const flagged = (id: string, more: object = {}) => ({ id, name: id, transport: "http", url: url(id), enabled: true, tokenUnconfirmed: true, addedWithoutToken: true, ...more });
		const guard = (current: unknown[] | undefined, restored: unknown[]) => flags(guardRestoredMcp(current === undefined ? undefined : text(current), text(restored))!);
		const same = text([flagged("a"), flagged("b", { enabled: false })]);
		assert.equal(guardRestoredMcp(same, same), same, "the same keyless rows on both sides are restored as they are");
		const dropped = (id: string) => [[id, true, undefined]];
		assert.deepEqual(guard(undefined, [flagged("a")]), dropped("a"), "unknown to the data folder");
		assert.deepEqual(guard([{ ...flagged("a"), tokenUnconfirmed: undefined, addedWithoutToken: undefined }], [flagged("a")]), dropped("a"), "saved with a token since");
		assert.deepEqual(guard([flagged("a", { addedWithoutToken: undefined })], [flagged("a")]), dropped("a"), "marked otherwise in the data folder");
		assert.deepEqual(guard([flagged("a", { url: url("elsewhere") })], [flagged("a")]), dropped("a"), "at another address now");
		assert.deepEqual(guard([flagged("other", { url: url("a") })], [flagged("a")]), dropped("a"), "its address under another id now");
		assert.deepEqual(guard([flagged("a"), flagged("a")], [flagged("a")]), dropped("a"), "its id stored twice now");
		assert.deepEqual(guard([flagged("a")], [flagged("a"), flagged("a")]), [...dropped("a"), ...dropped("a")], "its id stored twice in the backup");
		assert.deepEqual(guard([flagged("a", { addedWithoutToken: "yes" })], [flagged("a")]), dropped("a"), "not plainly true in the data folder");
		assert.deepEqual(guard([flagged("a")], [flagged("a", { addedWithoutToken: false })]), dropped("a"), "not plainly true in the backup");
		assert.deepEqual(guard([flagged("a")], [flagged("a", { tokenUnconfirmed: undefined })]), dropped("a"), "not marked in the backup");
		step("a restore keeps where a server's lack of a token came from only for the same keyless row on both sides");

		const home = join(scratch, "keyless-then-keyed");
		mkdirSync(home);
		const file = join(home, "mcp.json");
		const kept = new Map<string, object>();
		const listed = new Set<string>();
		const reads: string[] = [];
		const credentials = {
			list: async () => [...listed].map((id) => ({ providerId: `mcp-${id}`, type: "api_key" })),
			read: async (id: string) => (reads.push(id), kept.get(id)),
			modify: async (id: string, change: (current: unknown) => Promise<object>) => {
				const token = await change(undefined);
				kept.set(id, token);
				listed.add(id.slice(4));
				return token;
			},
			delete: async () => {},
		};
		const values = valuesInMemory();
		const started = async () => {
			const servers = new McpServers(home, credentials as never, values as never);
			await servers.start();
			return servers;
		};
		const sent = (id: string, from = 0) => requests.slice(from).filter((request) => request.path === `/${id}`).map((request) => request.authorization ?? "none");
		/** Whether server `id` was asked since request `from`, and only ever with `authorization` ("none" for none). */
		const only = (id: string, authorization: string, from = 0) => sent(id, from).length > 0 && sent(id, from).every((given) => given === authorization);
		let servers = await started();
		try {
			const server = (id: string) => servers.list().find((s) => s.id === id)!;
			const offered = () => ["keyed", "off", "quiet"].map((id) => [id, server(id).tokenNeedsEntry, server(id).tokenMayNeedEntry, server(id).hasToken]);
			await servers.save({ name: "Keyed", transport: "http", url: url("keyed") });
			await servers.save({ name: "Off", transport: "http", url: url("off"), enabled: false });
			await servers.save({ name: "Quiet", transport: "http", url: url("quiet") });
			const quiet = [["keyed", undefined, undefined, false], ["off", undefined, undefined, false], ["quiet", undefined, undefined, false]];
			assert.deepEqual([offered(), reads, only("keyed", "none"), only("quiet", "none"), sent("off")], [quiet, [], true, true, []], "new keyless servers are not offered a token");
			// The backup, taken now: its servers, and its index, which lists no token.
			const backup = readFileSync(file, "utf8");
			assert.deepEqual(flags(backup), [["keyed", true, true], ["off", true, true], ["quiet", true, true]]);

			// A token saved for two of them since, one of them off.
			await servers.save({ id: "keyed", name: "Keyed", transport: "http", url: url("keyed"), token: "saved since" });
			await servers.save({ id: "off", name: "Off", transport: "http", url: url("off"), enabled: false, token: "saved off" });
			assert.deepEqual([flags(readFileSync(file, "utf8")), sent("keyed").at(-1), sent("off")], [[["quiet", true, true], ["keyed", undefined, undefined], ["off", undefined, undefined]], "Bearer saved since", []]);
			await servers.stop();

			// The backup restored: its mcp.json guarded against the data folder's, its index in place, the Keychain as it was.
			const guarded = guardRestoredMcp(readFileSync(file, "utf8"), backup)!;
			assert.deepEqual(flags(guarded), [["keyed", true, undefined], ["off", true, undefined], ["quiet", true, true]]);
			writeFileSync(file, guarded);
			listed.clear();
			reads.length = 0;
			const restored = requests.length;
			const offeredAgain = [["keyed", undefined, true, false], ["off", undefined, true, false], ["quiet", undefined, undefined, false]];
			servers = await started();
			assert.deepEqual([offered(), server("off").status, reads, only("keyed", "none", restored), only("quiet", "none", restored), sent("off", restored)], [offeredAgain, "off", [], true, true, []], "the one saved with a token since is offered it, on or off, and the hidden token is neither read nor sent");
			assert.ok(servers.list().every((s) => !("addedWithoutToken" in s)));
			const firstStart = requests.length;
			await servers.stop();
			servers = await started();
			assert.deepEqual([offered(), reads, only("keyed", "none", firstStart), sent("off", restored)], [offeredAgain, [], true, []], "after a restart too");
			// Restored again from the same backup, or a backup of the restored folder: still offered.
			assert.deepEqual(flags(guardRestoredMcp(readFileSync(file, "utf8"), backup)!), flags(guarded));
			assert.equal(guardRestoredMcp(guarded, guarded), guarded);
			// Saved again without a token: still offered, and the keyless one still not.
			await servers.save({ id: "keyed", name: "Keyed again", transport: "http", url: url("keyed") });
			await servers.save({ id: "quiet", name: "Quiet again", transport: "http", url: url("quiet") });
			assert.deepEqual([offered(), reads], [offeredAgain, []]);
			step("a server added without a token and saved with one after a backup is offered it again once that backup is restored, after a restart too");

			// Entered again: sent to it alone; the one off is sent nothing until it is switched on.
			await servers.save({ id: "keyed", name: "Keyed", transport: "http", url: url("keyed"), token: "entered" });
			await servers.save({ id: "off", name: "Off", transport: "http", url: url("off"), enabled: false, token: "entered off" });
			assert.deepEqual([offered(), sent("keyed").at(-1), sent("off", restored)], [[["keyed", undefined, undefined, true], ["off", undefined, undefined, true], ["quiet", undefined, undefined, false]], "Bearer entered", []]);
			await servers.save({ id: "off", name: "Off", transport: "http", url: url("off"), enabled: true });
			assert.ok(only("off", "Bearer entered off", restored), String(sent("off", restored)));
			assert.ok(requests.slice(restored).every((request) => !request.authorization?.includes("saved")), "no token kept before the restore is sent after it");
			step("a token entered again after that restore, on or off, is sent to its server alone");
		} finally {
			await servers.stop();
			site.closeAllConnections();
			await new Promise((resolve) => site.close(resolve));
		}
	}

	// ---- One change to the servers at a time, values set again one by one, and marks that are not plainly `true` (#1747)
	//
	// Stand-ins kept in memory whose writes can be held or refused, and a program that writes down which of its variables it
	// was started with: what is checked is which token and values a server could be given, and in what order the changes
	// reach the Keychain and mcp.json.

	{
		const url = (path: string) => `http://127.0.0.1:1/${path}`;
		const http = (id: string, more: object = {}) => ({ id, name: id.toUpperCase(), transport: "http", url: url(id), enabled: true, ...more });
		const set = (...names: string[]) => names.map((name) => ({ name, set: true }));
		const program = (id: string, more: object = {}) => ({ id, name: id.toUpperCase(), transport: "stdio", command: "/usr/bin/false", args: [], enabled: true, variables: set("TOKEN"), ...more });
		const text = (entries: unknown) => JSON.stringify(entries, null, "\t");
		type Entry = { id?: unknown; tokenUnconfirmed?: unknown; variablesUnconfirmed?: unknown };
		const marksOf = (written: string | undefined) => (JSON.parse(written!) as Entry[]).map((entry) => [entry.id, entry.tokenUnconfirmed, entry.variablesUnconfirmed]);

		// Restored: a mark there with any value but `true` is one, written `true`, and one on the data folder's side vouches for nothing.
		const current = [http("a"), http("b", { tokenUnconfirmed: false }), http("c"), http("keyless"), program("p"), program("q", { variablesUnconfirmed: "no" }), program("plain", { variables: undefined })];
		const backup = [http("a", { tokenUnconfirmed: false }), http("b"), http("c", { tokenUnconfirmed: null }), http("keyless"), program("p", { variablesUnconfirmed: 0 }), program("q"), program("plain", { variables: undefined, variablesUnconfirmed: false })];
		const guarded = guardRestoredMcp(text(current), text(backup));
		assert.deepEqual(marksOf(guarded), [
			["a", true, undefined],
			["b", true, undefined],
			["c", true, undefined],
			["keyless", undefined, undefined],
			["p", undefined, true],
			["q", undefined, true],
			["plain", undefined, true],
		]);
		assert.deepEqual((JSON.parse(guarded!) as object[])[3], backup[3], "a keyless server restored as it was is left as it is");
		step("a restored mark that is not plainly true counts as one, on either side");

		const home = join(scratch, "one-at-a-time");
		mkdirSync(home);
		const startedWith = join(scratch, "started-with");
		const recorder = join(scratch, "recorder.mjs");
		writeFileSync(
			recorder,
			`
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [out, id] = process.argv.slice(2);
appendFileSync(out, JSON.stringify({ id, env: Object.fromEntries(["TOKEN", "EXTRA", "OTHER", ${JSON.stringify(AMBIENT_CANARY)}].filter((name) => name in process.env).map((name) => [name, process.env[name]])) }) + "\\n");
const reply = (to, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: to, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
	const message = JSON.parse(line);
	if (message.method === "initialize") reply(message.id, { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: id, version: "1" } });
	else if (message.method === "tools/list") reply(message.id, { tools: [] });
	else if (message.id !== undefined) reply(message.id, {});
});
`,
		);
		const recorded = (id: string, more: object = {}) => ({ id, name: id.toUpperCase(), transport: "stdio", command: process.execPath, args: [recorder, startedWith, id], enabled: true, ...more });
		/** What each start of program `id` was given, in order. */
		const given = (id: string) => (existsSync(startedWith) ? readFileSync(startedWith, "utf8").split("\n").filter((line) => line !== "") : [])
			.map((line) => JSON.parse(line) as { id: string; env: Record<string, string> }).filter((start) => start.id === id).map((start) => start.env);
		writeFileSync(join(home, "mcp.json"), text([
			// Marks written by hand, or by something else, as false and as other than true: each is one.
			recorded("prog", { variables: set("TOKEN", "EXTRA", "OTHER"), variablesUnconfirmed: false }),
			recorded("plain", { variablesUnconfirmed: "yes" }),
			http("web", { tokenUnconfirmed: false }),
			http("site"),
			http("keyless"),
		]));
		const account = (id: string) => `mcp-variables/${id}`;
		const kept = new Map<string, Record<string, string>>([[account("prog"), { TOKEN: "old token", EXTRA: "old extra", OTHER: "old other" }]]);
		const valueReads: string[] = [];
		const sets: string[] = [];
		let onSet: ((name: string) => Promise<void>) | undefined;
		const values = valuesInMemory(kept, (name) => void valueReads.push(name), async (variable) => {
			sets.push(variable);
			await onSet?.(variable);
		});
		const listed = new Set(["web", "site"]);
		const tokenReads: string[] = [];
		const written: string[] = [];
		const saved = new Map<string, unknown>();
		let onWrite: (() => Promise<void>) | undefined;
		const credentials = {
			list: async () => [...listed].map((id) => ({ providerId: `mcp-${id}`, type: "api_key" })),
			read: async (id: string) => (tokenReads.push(id), saved.get(id) ?? { type: "api_key", key: `token of ${id}` }),
			modify: async (id: string, change: (current: unknown) => Promise<unknown>) => {
				written.push(id);
				await onWrite?.();
				const token = await change(undefined);
				saved.set(id, token);
				return token;
			},
			delete: async () => {},
		};
		const stored = (id: string) => (JSON.parse(readFileSync(join(home, "mcp.json"), "utf8")) as Entry[]).find((entry) => entry.id === id);
		const started = async () => {
			const servers = new McpServers(home, credentials as never, values as never);
			await servers.start();
			return servers;
		};
		/** A promise to hold a write on, and what lets it go. */
		const gate = () => {
			let open!: () => void;
			const shut = new Promise<void>((resolve) => (open = resolve));
			return { shut, open };
		};
		const turns = async () => {
			for (let n = 0; n < 5; n++) await new Promise((resolve) => setImmediate(resolve));
		};
		const withheld = /It was not started, since pi² cannot tell its variables' values were set for this program and arguments/;
		let servers = await started();
		try {
			const server = (id: string) => servers.list().find((s) => s.id === id)!;
			assert.deepEqual([tokenReads, valueReads], [["mcp-site"], []], "a mark of false sends no token and gives no value");
			assert.deepEqual([given("prog"), server("prog").variablesUnconfirmed, server("prog").variables], [[], true, ["TOKEN", "EXTRA", "OTHER"].map((name) => ({ name, set: false }))]);
			assert.match(server("prog").error!, withheld);
			assert.deepEqual([given("plain"), server("plain").status, server("plain").variablesUnconfirmed], [[{}], "connected", undefined], "a program that lists no value is started as before, marked or not");
			assert.deepEqual([server("web").tokenNeedsEntry, server("web").hasToken, server("site").tokenNeedsEntry, server("site").hasToken], [true, false, undefined, true]);
			assert.equal(server("keyless").tokenNeedsEntry, undefined, "a keyless server is not said to need a token");
			step("a mark that is not plainly true, as the engine starts, withholds what it marks, and a keyless server is as before");

			// A value that could not be written gives nothing.
			onSet = async () => {
				throw new Error("The Keychain refused the value.");
			};
			await assert.rejects(servers.setVariable("prog", "TOKEN", "lost"), /The Keychain refused the value\./);
			assert.deepEqual([given("prog"), server("prog").variablesUnconfirmed], [[], true]);
			// Two set again at once: the second waits for the first, and neither undoes the other.
			const first = gate();
			onSet = (name) => (name === "TOKEN" ? first.shut : Promise.resolve());
			sets.length = 0;
			const token = servers.setVariable("prog", "TOKEN", "new token");
			const extra = servers.setVariable("prog", "EXTRA", "new extra");
			await turns();
			assert.deepEqual(sets, ["TOKEN"], "one change at a time");
			first.open();
			await Promise.all([token, extra]);
			onSet = undefined;
			assert.deepEqual(server("prog").variables, [{ name: "TOKEN", set: true }, { name: "EXTRA", set: true }, { name: "OTHER", set: false }]);
			assert.equal(server("prog").variablesUnconfirmed, undefined);
			assert.equal(stored("prog")!.variablesUnconfirmed, undefined);
			assert.equal(kept.get(account("prog"))!.OTHER, "old other", "what is kept for one not set again stays kept");
			// The first may have been started too, with its own value alone, before the second was set.
			const both = { TOKEN: "new token", EXTRA: "new extra" };
			assert.ok(given("prog").some((env) => JSON.stringify(env) === JSON.stringify(both)), JSON.stringify(given("prog")));
			assert.ok(given("prog").every((env) => !("OTHER" in env)), "and is not given");
			// Started again: still only what was set again. Saved with other arguments, it is given none of them.
			const before = given("prog").length;
			await servers.stop();
			servers = await started();
			await servers.save({ id: "prog", name: "PROG", transport: "stdio", command: process.execPath, args: [recorder, startedWith, "prog", "--other"] });
			assert.deepEqual([given("prog").slice(before), server("prog").variablesUnconfirmed], [[both], true]);
			assert.match(server("prog").error!, withheld);
			step("values set again one at a time, or at once, are each given alone, and one not set again never is, after a restart too, nor to other arguments");

			// Two saves of one server with its token: the second waits for the first, and marks it before its own write, which is cut off.
			const held = gate();
			onWrite = () => held.shut;
			const saving = servers.save({ id: "site", name: "SITE", transport: "http", url: url("site"), token: "first" });
			await until("the first token to be written", () => written.length === 1);
			onWrite = async () => {
				throw new Error("The write was cut off.");
			};
			const moving = servers.save({ id: "site", name: "SITE", transport: "http", url: url("elsewhere"), token: "second" });
			moving.catch(() => {});
			await turns();
			assert.deepEqual(written, ["mcp-site"], "the second waits");
			held.open();
			await saving;
			await assert.rejects(moving, /The write was cut off\./);
			onWrite = undefined;
			assert.deepEqual(written, ["mcp-site", "mcp-site"]);
			assert.equal(stored("site")!.tokenUnconfirmed, true, "the token the cut-off write may have left is not sent");
			tokenReads.length = 0;
			await servers.reconnect("site");
			assert.deepEqual([tokenReads, server("site").tokenNeedsEntry], [[], true]);
			step("saves of one server run one at a time, so none takes off the mark another put on before its write");

			// Removed while a value is being set: the removal waits, and takes every value with it.
			const setting = gate();
			onSet = () => setting.shut;
			const late = servers.setVariable("prog", "OTHER", "late");
			const removing = servers.remove("prog");
			await turns();
			assert.ok(kept.has(account("prog")), "the removal waits");
			setting.open();
			await Promise.all([late, removing]);
			onSet = undefined;
			assert.deepEqual([kept.has(account("prog")), server("prog")], [false, undefined], "no value is left behind");
			step("a server removed while one of its values is set goes with every value");

			// A change does not wait for a connection that never comes.
			writeFileSync(slow("stuck"), "");
			const stuck = { name: "Stuck", transport: "stdio", command: process.execPath, args: [serverPath, "stuck", startsFile, slow("stuck"), String(livesPort()), livesToken] };
			const connecting = servers.save(stuck);
			await until("the stuck server to start", () => starts("stuck").length === 1);
			assert.equal(server("stuck").status, "connecting");
			await servers.save({ id: "keyless", name: "KEYLESS", transport: "http", url: url("keyless"), enabled: false });
			await servers.save({ ...stuck, id: "stuck", enabled: false });
			await connecting;
			assert.equal(server("stuck").status, "off");
			rmSync(slow("stuck"));
			step("a change to the servers does not wait for one still connecting");

			noAmbient(startedWith);
			step("no program started here was given a variable of the environment the test was started with");
		} finally {
			await servers.stop();
		}
	}

	// ---- A server edited to another address or program, back again, and a token entered as mcp.json fails (#1747)
	//
	// Stand-ins kept in memory, as above, and the recorder for programs: what is checked is which token and values each
	// server could be given after each save, and what mcp.json holds as a token is written, or once a write of it fails.

	{
		const url = (path: string) => `http://127.0.0.1:1/${path}`;
		const http = (id: string, more: object = {}) => ({ id, name: id.toUpperCase(), transport: "http", url: url(id), enabled: true, ...more });
		const recorder = join(scratch, "recorder.mjs");
		const out = join(scratch, "edited-starts");
		const args = (id: string, ...more: string[]) => [recorder, out, id, ...more];
		const program = (id: string, more: object = {}) =>
			({ id, name: id.toUpperCase(), transport: "stdio", command: process.execPath, args: args(id), enabled: true, variables: [{ name: "TOKEN", set: true }], ...more });
		const given = (id: string) => (existsSync(out) ? readFileSync(out, "utf8").split("\n").filter((line) => line !== "") : [])
			.map((line) => JSON.parse(line) as { id: string; env: Record<string, string> }).filter((start) => start.id === id).map((start) => start.env);
		const home = join(scratch, "edited");
		mkdirSync(home);
		const file = join(home, "mcp.json");
		writeFileSync(file, JSON.stringify([
			http("web"), http("keyed"), http("site"), http("back"), http("quiet", { tokenUnconfirmed: true, addedWithoutToken: true }), http("twice"), http("twice", { url: url("other") }),
			program("prog"), program("swap"), program("same"), program("free", { variables: undefined }),
		], null, "\t"));
		const listed = new Set(["web", "keyed", "site", "back", "twice"]);
		const values = new Map(["prog", "swap", "same"].map((id): [string, Record<string, string>] => [`mcp-variables/${id}`, { TOKEN: `old ${id}` }]));
		const tokenReads: string[] = [];
		const written: string[] = [];
		const saved = new Map<string, unknown>();
		let onWrite: (() => void) | undefined;
		const credentials = {
			list: async () => [...listed].map((id) => ({ providerId: `mcp-${id}`, type: "api_key" })),
			read: async (id: string) => (tokenReads.push(id), saved.get(id) ?? { type: "api_key", key: `token of ${id}` }),
			modify: async (id: string, change: (current: unknown) => Promise<unknown>) => {
				written.push(id);
				onWrite?.();
				const token = await change(undefined);
				saved.set(id, token);
				return token;
			},
			delete: async () => {},
		};
		const standIn = valuesInMemory(values);
		type Entry = { id: string; url?: string; tokenUnconfirmed?: true; variablesUnconfirmed?: true; addedWithoutToken?: true };
		const stored = (id: string) => (JSON.parse(readFileSync(file, "utf8")) as Entry[]).filter((entry) => entry.id === id).map((entry) => [entry.url, entry.tokenUnconfirmed]);
		const servers = new McpServers(home, credentials as never, standIn as never);
		/** The tokens read as server `id` is connected again. */
		const reads = async (id: string) => {
			tokenReads.length = 0;
			await servers.reconnect(id);
			return [...tokenReads];
		};
		const withheld = /It was not started, since pi² cannot tell its variables' values were set for this program and arguments/;
		try {
			await servers.start();
			const server = (id: string) => servers.list().find((s) => s.id === id)!;
			assert.deepEqual(tokenReads.sort(), ["mcp-back", "mcp-keyed", "mcp-site", "mcp-web"]);
			assert.deepEqual(["prog", "swap", "same", "free"].map(given), [[{ TOKEN: "old prog" }], [{ TOKEN: "old swap" }], [{ TOKEN: "old same" }], [{}]]);

			// Moved without its token, and back: never sent the token again. Unchanged: sent it as before.
			await servers.save({ id: "web", name: "WEB", transport: "http", url: url("elsewhere") });
			assert.deepEqual([stored("web"), await reads("web"), server("web").tokenNeedsEntry], [[[url("elsewhere"), true]], [], true]);
			await servers.save({ id: "web", name: "WEB", transport: "http", url: url("web") });
			assert.deepEqual([stored("web"), await reads("web")], [[[url("web"), true]], []]);
			await servers.save({ id: "keyed", name: "Keyed renamed", transport: "http", url: ` ${url("keyed")} ` });
			assert.deepEqual([stored("keyed"), await reads("keyed"), server("keyed").hasToken], [[[url("keyed"), undefined]], ["mcp-keyed"], true]);
			// Run as a program meanwhile, then back at the same address; an id stored twice; a keyless one moved stays keyless.
			await servers.save({ id: "back", name: "BACK", transport: "stdio", command: process.execPath, args: args("back") });
			await servers.save({ id: "back", name: "BACK", transport: "http", url: url("back") });
			await servers.save({ id: "twice", name: "TWICE", transport: "http", url: url("twice") });
			await servers.save({ id: "quiet", name: "QUIET", transport: "http", url: url("loud") });
			assert.deepEqual([stored("back"), await reads("back"), stored("twice"), await reads("twice"), stored("quiet"), await reads("quiet")],
				[[[url("back"), true]], [], [[url("twice"), true]], [], [[url("loud"), true]], []]);
			assert.deepEqual([server("back").tokenNeedsEntry, server("quiet").tokenNeedsEntry, server("quiet").tokenMayNeedEntry], [true, undefined, undefined]);
			step("a server saved at another address, by way of a program or back, or under an id stored twice, is sent no token; one unchanged is, and a keyless one stays so");

			// A token entered with a new address: the server is marked at its old one, on disk, before the token is written.
			let asWritten: unknown;
			onWrite = () => (asWritten = stored("keyed"));
			await servers.save({ id: "keyed", name: "KEYED", transport: "http", url: url("moved"), token: "entered" });
			assert.deepEqual([asWritten, stored("keyed"), await reads("keyed")], [[[url("keyed"), true]], [[url("moved"), undefined]], ["mcp-keyed"]]);
			// The same, with mcp.json not to be written once the token is: the old address stays marked, on disk and here.
			let before = "";
			onWrite = () => {
				before = readFileSync(file, "utf8");
				rmSync(file);
				mkdirSync(file);
			};
			await assert.rejects(servers.save({ id: "keyed", name: "KEYED", transport: "http", url: url("third"), token: "lost" }), /EISDIR/);
			onWrite = undefined;
			rmSync(file, { recursive: true });
			writeFileSync(file, before);
			assert.deepEqual([stored("keyed"), server("keyed").url, server("keyed").tokenNeedsEntry, await reads("keyed")], [[[url("moved"), true]], url("moved"), true, []]);
			// And with mcp.json not to be written at all: no token is written, and the server is as it was.
			written.length = 0;
			before = readFileSync(file, "utf8");
			rmSync(file);
			mkdirSync(file);
			await assert.rejects(servers.save({ id: "site", name: "SITE", transport: "http", url: url("newsite"), token: "never" }), /EISDIR/);
			await assert.rejects(servers.save({ id: "site", name: "SITE", transport: "http", url: url("newsite") }), /EISDIR/);
			rmSync(file, { recursive: true });
			writeFileSync(file, before);
			assert.deepEqual([written, server("site").url, server("site").hasToken, await reads("site")], [[], url("site"), true, ["mcp-site"]]);
			step("a token entered for a new address is written only once the old one is marked on disk, and a save mcp.json does not keep changes nothing");

			// Programs: other arguments, back again, or by way of a URL: given none of the values until one is set again.
			await servers.save({ id: "prog", name: "PROG", transport: "stdio", command: process.execPath, args: args("prog", "--other") });
			assert.deepEqual([given("prog").length, server("prog").variablesUnconfirmed, server("prog").variables], [1, true, [{ name: "TOKEN", set: false }]]);
			assert.match(server("prog").error!, withheld);
			await servers.save({ id: "prog", name: "PROG", transport: "stdio", command: process.execPath, args: args("prog") });
			await servers.save({ id: "swap", name: "SWAP", transport: "http", url: url("swap") });
			await servers.save({ id: "swap", name: "SWAP", transport: "stdio", command: process.execPath, args: args("swap") });
			assert.deepEqual([given("prog").length, given("swap").length, server("prog").variablesUnconfirmed, server("swap").variablesUnconfirmed], [1, 1, true, true]);
			await servers.setVariable("prog", "TOKEN", "new prog");
			assert.deepEqual([given("prog").at(-1), server("prog").variablesUnconfirmed], [{ TOKEN: "new prog" }, undefined]);
			// Unchanged, or with no value listed: started as before.
			await servers.save({ id: "same", name: "Same renamed", transport: "stdio", command: ` ${process.execPath} `, args: [...args("same"), ""] });
			await servers.save({ id: "free", name: "FREE", transport: "stdio", command: process.execPath, args: args("free", "--other") });
			assert.deepEqual([given("same"), given("free"), server("same").variablesUnconfirmed, server("free").variablesUnconfirmed], [[{ TOKEN: "old same" }, { TOKEN: "old same" }], [{}, {}], undefined, undefined]);
			noAmbient(out);
			step("a program saved with other arguments, back again or by way of a URL, is given no value until one is set again; one unchanged, or with none, is as before");
		} finally {
			await servers.stop();
		}
	}

	// ---- A token or values read while their server is changed and changed back (#1747)
	//
	// Stand-ins kept in memory whose reads can be held, each let go with what a store read part way through the changes may
	// give: the secret saved in between, for another address or program. Each secret writes down when it is taken, so what
	// is checked is whether a held read's answer is ever used, not where it is sent; the changes in between switch the server
	// off, so nothing they save is sent. The one read that stands goes, as the other checks here do, to a closed local port.

	{
		const url = (path: string) => `http://127.0.0.1:1/${path}`;
		const http = (id: string, more: object = {}) => ({ id, name: id, transport: "http", url: url(id), enabled: true, ...more });
		const program = (args: string[], more: object = {}) => ({ id: "prog", name: "prog", transport: "stdio", command: "/usr/bin/false", args, ...more });
		const off = { enabled: false };
		const home = join(scratch, "changed-back");
		mkdirSync(home);
		const ids = ["swap", "failed", "replaced", "steady", "back"];
		writeFileSync(join(home, "mcp.json"), JSON.stringify([
			http("swap"), http("failed"), http("replaced"), http("steady"), http("back", off), program([], { ...off, variables: [{ name: "TOKEN", set: true }] }),
		], null, "\t"));
		/** Every secret a held read was let go with that was then taken, in order. */
		const taken: string[] = [];
		const secret = (value: string) => ({ type: "api_key", get key() { return (taken.push(value), value); } });
		const holding = new Map<string, { asked: boolean; answer: Promise<unknown>; release: (answer: unknown) => void }>();
		/** Holds the next read of `account` until it is let go, with what it is to answer. */
		const holdNext = (account: string) => {
			let release!: (answer: unknown) => void;
			const held = { asked: false, answer: new Promise<unknown>((resolve) => (release = resolve)), release: (answer: unknown) => release(answer) };
			holding.set(account, held);
			return held;
		};
		const answered = async (account: string, now: () => unknown): Promise<unknown> => {
			const held = holding.get(account);
			if (held === undefined) return now();
			holding.delete(account);
			held.asked = true;
			return held.answer;
		};
		const kept = new Map<string, object>(ids.map((id) => [`mcp-${id}`, { type: "api_key", key: `saved for ${id}` }]));
		const listed = new Set(ids);
		const refused = new Set<string>();
		const credentials = {
			list: async () => [...listed].map((id) => ({ providerId: `mcp-${id}`, type: "api_key" })),
			read: (id: string) => answered(id, () => kept.get(id)),
			modify: async (id: string, change: (current: unknown) => Promise<object>) => {
				if (refused.has(id)) throw new Error("The Keychain refused the token.");
				const token = await change(undefined);
				kept.set(id, token);
				listed.add(id.slice(4));
				return token;
			},
			delete: async (id: string) => void (kept.delete(id), listed.delete(id.slice(4))),
		};
		const inMemory = valuesInMemory(new Map([["mcp-variables/prog", { TOKEN: "set for prog" }]]));
		// The first read of prog's values, as the servers start, fails, so that none are held and starting it reads them again.
		let unread = true;
		const values = {
			...inMemory,
			readItem: async (account: string) => {
				if (unread) {
					unread = false;
					throw new Error("The Keychain could not be read.");
				}
				return answered(account, () => inMemory.readItem(account));
			},
		};
		const servers = new McpServers(home, credentials as never, values as never);
		try {
			const swap = holdNext("mcp-swap");
			const failed = holdNext("mcp-failed");
			const replaced = holdNext("mcp-replaced");
			const steady = holdNext("mcp-steady");
			const starting = servers.start();
			await until("the tokens to be read as the servers start", () => [swap, failed, replaced, steady].every((held) => held.asked));

			// Saved at B with B's token, then back at A with A's again: the read may give B's.
			await servers.save({ id: "swap", name: "swap", transport: "http", url: url("swap-b"), token: "B's for swap", ...off });
			await servers.save({ id: "swap", name: "swap", transport: "http", url: url("swap"), token: "A's again for swap", ...off });
			// B's token not kept, then A's saved again.
			refused.add("mcp-failed");
			await assert.rejects(servers.save({ id: "failed", name: "failed", transport: "http", url: url("failed-b"), token: "B's for failed", ...off }), /refused/);
			refused.clear();
			await servers.save({ id: "failed", name: "failed", transport: "http", url: url("failed"), token: "A's again for failed", ...off });
			// Removed, and another server added under its id at its address, with a token of its own.
			await servers.remove("replaced");
			await servers.save({ name: "replaced", transport: "http", url: url("replaced"), token: "the new server's", ...off });
			// The other way: read for B, saved at A with A's token, then at B again with B's.
			const back = holdNext("mcp-back");
			const backAtB = servers.save({ id: "back", name: "back", transport: "http", url: url("back-b"), token: "B's for back" });
			await until("back's token to be read at B", () => back.asked);
			await servers.save({ id: "back", name: "back", transport: "http", url: url("back"), token: "A's for back", ...off });
			await servers.save({ id: "back", name: "back", transport: "http", url: url("back-b"), token: "B's again for back", ...off });
			// A program read for, given another's arguments and a value for them, then back with its own value set again: its
			// variables are listed as they were.
			const prog = holdNext("mcp-variables/prog");
			const progStarting = servers.save(program([]));
			await until("prog's values to be read", () => prog.asked);
			await servers.save(program(["--other"], off));
			await servers.setVariable("prog", "TOKEN", "set for the other arguments");
			await servers.save(program([], off));
			await servers.setVariable("prog", "TOKEN", "set again for prog");

			swap.release(secret("B's for swap"));
			failed.release(secret("B's for failed"));
			replaced.release(secret("the old server's"));
			back.release(secret("A's for back"));
			prog.release({ values: { get TOKEN() { return (taken.push("the other arguments'"), "the other arguments'"); } }, generation: undefined });
			await Promise.all([backAtB, progStarting]);
			assert.deepEqual(taken, [], "no secret read while its server was changed is used, back as it was too");
			// One server's read is not undone by changes to the others.
			steady.release(secret("steady's own"));
			await starting;
			assert.deepEqual(taken, ["steady's own"]);
			const server = (id: string) => servers.list().find((s) => s.id === id)!;
			assert.deepEqual([...ids.map((id) => server(id).hasToken), server("prog").variablesUnconfirmed], [true, true, true, true, true, undefined], "each as it was saved last");
			step("a token or values read while their server is changed, back as it was or replaced, after a failed save too, are never used; another's read stands");
		} finally {
			await servers.stop();
		}
	}

	// ---- A real restore at the same addresses, whose index lists no token saved since the backup, then a start (#1747)
	//
	// restoreBackup on a data folder of the test's own, then McpServers started on it with stand-ins for the Keychain: its
	// index is the restored credentials.json itself, its tokens and values kept in memory, and a local stand-in server writes
	// down the authorization each request came with. Programs are the recorder above, which writes down what it was given.

	{
		const requests: { path: string; authorization: string | undefined }[] = [];
		const site = createServer((request, response) => {
			requests.push({ path: request.url ?? "", authorization: request.headers.authorization });
			request.resume();
			response.writeHead(400).end("not a server");
		});
		await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
		const url = (path: string) => `http://127.0.0.1:${(site.address() as AddressInfo).port}/${path}`;
		const http = (id: string, more: object = {}) => ({ id, name: id.toUpperCase(), transport: "http", url: url(id), enabled: true, ...more });
		const recorder = join(scratch, "recorder.mjs");
		const out = join(scratch, "restored-real-starts");
		const program = (id: string, names: string[], extra: string[] = []) =>
			({ id, name: id.toUpperCase(), transport: "stdio", command: process.execPath, args: [recorder, out, id, ...extra], enabled: true, variables: names.map((name) => ({ name, set: true })) });
		const given = (id: string) => (existsSync(out) ? readFileSync(out, "utf8").split("\n").filter((line) => line !== "") : [])
			.map((line) => JSON.parse(line) as { id: string; env: Record<string, string> }).filter((start) => start.id === id).map((start) => start.env);
		const text = (entries: unknown) => JSON.stringify(entries, null, "\t");
		const keyless = http("quiet", { tokenUnconfirmed: true, addedWithoutToken: true });
		const home = join(scratch, "restored-real");
		mkdirSync(home);
		// The data folder now: tokens saved for three servers since the backup, and its index listing them.
		writeFileSync(join(home, "mcp.json"), text([http("keyed"), http("off", { enabled: false }), http("listed"), keyless, program("prog", ["TOKEN", "EXTRA"]), program("spare", ["OTHER"])]));
		writeFileSync(join(home, "credentials.json"), JSON.stringify({ "mcp-keyed": "api_key", "mcp-off": "api_key", "mcp-listed": "api_key" }));
		const kept = new Map<string, { type: string; key: string }>(["keyed", "off", "listed"].map((id) => [`mcp-${id}`, { type: "api_key", key: `kept for ${id}` }]));
		const values = new Map<string, Record<string, string>>([["mcp-variables/prog", { TOKEN: "old token", EXTRA: "old extra" }], ["mcp-variables/spare", { OTHER: "old other" }]]);
		// The backup: the same addresses, every row unmarked but the keyless one, its programs' arguments older, and a stale
		// index listing one token alone.
		let made = 0;
		const backupOf = (servers: string, index: string) => {
			const folder = join(scratch, `restored-real-backup-${++made}`);
			mkdirSync(folder);
			writeFileSync(join(folder, "manifest.json"), JSON.stringify({ app: "pi2", format: 1, createdAt: 0 }));
			writeFileSync(join(folder, "session.sqlite"), "a stand-in database");
			writeFileSync(join(folder, "mcp.json"), servers);
			writeFileSync(join(folder, "credentials.json"), index);
			return folder;
		};
		const backup = backupOf(
			text([http("keyed"), http("off", { enabled: false }), http("listed"), keyless, program("prog", ["TOKEN", "EXTRA"], ["older"]), program("spare", ["OTHER"], ["older"])]),
			JSON.stringify({ "mcp-listed": "api_key" }),
		);
		restoreBackup(home, backup);
		const index = () => JSON.parse(readFileSync(join(home, "credentials.json"), "utf8")) as Record<string, string>;
		const reads: string[] = [];
		const valueReads: string[] = [];
		const credentials = {
			list: async () => Object.entries(index()).map(([providerId, type]) => ({ providerId, type })),
			read: async (id: string) => (reads.push(id), kept.get(id)),
			modify: async (id: string, change: (current: unknown) => Promise<{ type: string; key: string }>) => {
				const token = await change(undefined);
				kept.set(id, token);
				writeFileSync(join(home, "credentials.json"), JSON.stringify({ ...index(), [id]: token.type }));
				return token;
			},
			delete: async () => {},
		};
		const standIn = valuesInMemory(values, (name) => void valueReads.push(name));
		const started = async () => {
			const servers = new McpServers(home, credentials as never, standIn as never);
			await servers.start();
			return servers;
		};
		const sent = (id: string, from = 0) => requests.slice(from).filter((request) => request.path === `/${id}`).map((request) => request.authorization ?? "none");
		const only = (id: string, authorization: string, from = 0) => sent(id, from).length > 0 && sent(id, from).every((given) => given === authorization);
		const withheld = /It was not started, since pi² cannot tell its variables' values were set for this program and arguments: in Variables…, set again only the ones it needs and remove the ones it does not\.$/;
		let servers = await started();
		try {
			const server = (id: string) => servers.list().find((s) => s.id === id)!;
			const offered = () => ["keyed", "off", "listed", "quiet"].map((id) => [id, server(id).tokenNeedsEntry, server(id).tokenMayNeedEntry, server(id).hasToken]);
			const restoredOffer = [["keyed", undefined, true, false], ["off", undefined, true, false], ["listed", undefined, undefined, true], ["quiet", undefined, undefined, false]];
			for (let n = 0; n < 3; n++) assert.deepEqual(offered(), restoredOffer, "the one saved with a token since the backup is offered it, on or off; the listed one and the keyless one are as before");
			assert.deepEqual([reads, only("keyed", "none"), only("listed", "Bearer kept for listed"), only("quiet", "none"), sent("off"), server("off").status], [["mcp-listed"], true, true, true, [], "off"], "only the listed one's token is read and sent, and showing them reads none");
			assert.ok(servers.list().every((s) => !["tokenUnconfirmed", "addedWithoutToken"].some((mark) => mark in s)));
			for (const id of ["prog", "spare"]) {
				assert.deepEqual([given(id), server(id).variablesUnconfirmed, server(id).variables!.every((variable) => !variable.set)], [[], true, true], id);
				assert.match(server(id).error!, withheld, `${id} is not started at all`);
			}
			assert.deepEqual(valueReads, []);
			step("a real restore at the same address whose index lists no token offers Enter Token…, reading and sending none, and starts no marked program");

			// A backup of the restored folder, restored; and the first backup restored again: the same, after a restart too.
			const first = readFileSync(join(home, "mcp.json"), "utf8");
			await servers.stop();
			restoreBackup(home, backupOf(first, readFileSync(join(home, "credentials.json"), "utf8")));
			assert.equal(readFileSync(join(home, "mcp.json"), "utf8"), first);
			restoreBackup(home, backup);
			assert.equal(readFileSync(join(home, "mcp.json"), "utf8"), first);
			reads.length = 0;
			const again = requests.length;
			servers = await started();
			assert.deepEqual([offered(), reads, only("keyed", "none", again), sent("off", again), given("prog"), given("spare")], [restoredOffer, ["mcp-listed"], true, [], [], []]);
			step("a backup of the restored folder, or the same backup restored again, keeps the offer, after a restart too");

			// Entered again, one by one: each token to its server alone, the one off kept off; a value it needs set again, and the
			// names a program does not need removed.
			await servers.save({ id: "keyed", name: "KEYED", transport: "http", url: url("keyed"), enabled: true, token: "entered" });
			assert.deepEqual([offered()[0], offered()[1], sent("keyed").at(-1)], [["keyed", undefined, undefined, true], ["off", undefined, true, false], "Bearer entered"]);
			await servers.save({ id: "off", name: "OFF", transport: "http", url: url("off"), enabled: false, token: "entered off" });
			assert.deepEqual([offered()[1], server("off").status, sent("off", again)], [["off", undefined, undefined, true], "off", []]);
			await servers.setVariable("prog", "TOKEN", "new token");
			assert.deepEqual([given("prog"), server("prog").variables, server("prog").variablesUnconfirmed], [[{ TOKEN: "new token" }], [{ name: "TOKEN", set: true }, { name: "EXTRA", set: false }], undefined]);
			await servers.removeVariable("prog", "EXTRA");
			await servers.removeVariable("spare", "OTHER");
			assert.deepEqual([given("prog").at(-1), given("spare"), server("spare").variablesUnconfirmed, server("spare").variables], [{ TOKEN: "new token" }, [{}], undefined, undefined]);
			assert.deepEqual(values.get("mcp-variables/prog"), { TOKEN: "new token" });
			await servers.stop();
			servers = await started();
			assert.deepEqual([offered(), given("prog").at(-1), given("spare").at(-1)], [[
				["keyed", undefined, undefined, true],
				["off", undefined, undefined, true],
				["listed", undefined, undefined, true],
				["quiet", undefined, undefined, false],
			], { TOKEN: "new token" }, {}]);
			assert.ok(requests.every((request) => !["kept for keyed", "kept for off"].some((token) => request.authorization?.includes(token))), "no token kept before the restore went to a server marked");
			assert.ok([...given("prog"), ...given("spare")].every((env) => !Object.values(env).some((value) => value.startsWith("old "))), "nor any value kept before it");
			step("each token entered again goes to its server alone, on or off; a value set again alone is given, and removing the names a program does not need starts it");
			noAmbient(out);
			step("nor was any program started after a restore");
		} finally {
			await servers.stop();
			site.closeAllConnections();
			await new Promise((resolve) => site.close(resolve));
		}
	}

	// ---- A Keychain write that an engine since killed had begun, landing after a restart (#1747)
	//
	// The Keychain is a map here, and an engine killed is one whose write neither lands nor ends, left behind as another is
	// started on its data folder; the write then lands when the check lets it, over whatever was saved meanwhile. The values
	// go through the real VariableValues, stamps and all. A local stand-in server writes down the authorization each request
	// came with, and programs are the recorder above: what is checked is what each is sent or given, and that nothing kept is
	// removed.

	{
		const requests: { path: string; authorization: string | undefined }[] = [];
		const site = createServer((request, response) => {
			requests.push({ path: request.url ?? "", authorization: request.headers.authorization });
			request.resume();
			response.writeHead(400).end("not a server");
		});
		await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
		const url = (path: string) => `http://127.0.0.1:${(site.address() as AddressInfo).port}/${path}`;
		const http = (id: string, more: object = {}) => ({ id, name: id, transport: "http", url: url(id), enabled: true, ...more });
		const out = join(scratch, "late-starts");
		/** A program as it is saved: its variables are not part of that. */
		const program = (id: string, ...more: string[]) => ({ id, name: id, transport: "stdio", command: process.execPath, args: [join(scratch, "recorder.mjs"), out, id, ...more], enabled: true });
		const listing = (id: string, names: string[], more: object = {}) => ({ ...program(id), variables: names.map((name) => ({ name, set: true })), ...more });
		const given = (id: string) => (existsSync(out) ? readFileSync(out, "utf8").split("\n").filter((line) => line !== "") : [])
			.map((line) => JSON.parse(line) as { id: string; env: Record<string, string> }).filter((start) => start.id === id).map((start) => start.env);
		const sent = (path: string, from = 0) => requests.slice(from).filter((request) => request.path === `/${path}`).map((request) => request.authorization ?? "none");
		/** Whether `path` was asked since request `from`, and only ever with `authorization` ("none" for none). */
		const only = (path: string, authorization: string, from: number) => sent(path, from).length > 0 && sent(path, from).every((each) => each === authorization);

		const account = (id: string) => `mcp-variables/${id}`;
		const tokens = new Map<string, { type: string; key: string; boundTo?: object }>();
		const listed = new Set<string>();
		const items = new Map<string, Record<string, unknown>>();
		let mode: "take" | "refuse" | "cut" = "take";
		const late: (() => void)[] = [];
		/** One write to the Keychain: it lands, is refused, or is cut off, to land when `late` is called or never. */
		const put = (land: () => void): Promise<void> => {
			if (mode === "refuse") return Promise.reject(new Error("The Keychain refused it."));
			if (mode === "take") return Promise.resolve(land());
			late.push(land);
			return new Promise(() => {});
		};
		const credentials = {
			list: async () => [...listed].map((providerId) => ({ providerId, type: "api_key" })),
			read: async (id: string) => structuredClone(tokens.get(id)),
			modify: async (id: string, change: (current: unknown) => Promise<{ type: string; key: string }>) => {
				const token = await change(undefined);
				await put(() => void tokens.set(id, token));
				listed.add(id);
				return token;
			},
			delete: async (id: string) => void (tokens.delete(id), listed.delete(id)),
		};
		const objects = {
			read: async (name: string) => structuredClone(items.get(name)),
			write: (name: string, value: object) => put(() => void items.set(name, structuredClone(value) as Record<string, unknown>)),
			delete: async (name: string) => void items.delete(name),
			exclusive: <T>(_name: string, change: () => Promise<T>) => change(),
		};
		const logged: string[] = [];
		const started = async (folder: string) => {
			const servers = new McpServers(folder, credentials as never, new VariableValues(objects));
			servers.log = (...parts) => void logged.push(parts.join(" "));
			await servers.start();
			return servers;
		};
		const home = join(scratch, "late");
		mkdirSync(home);
		const file = join(home, "mcp.json");
		type Row = { id: string; tokenUnconfirmed?: true; variablesUnconfirmed?: true; tokenBinding?: string; variablesBinding?: string };
		const row = (id: string) => (JSON.parse(readFileSync(file, "utf8")) as Row[]).find((entry) => entry.id === id)!;
		/** Starts an engine, kills it once the write `change` makes has begun, and answers what lands that write. */
		const killed = async (change: (servers: McpServers) => Promise<unknown>): Promise<() => void> => {
			const engine = await started(home);
			const before = late.length;
			mode = "cut";
			change(engine).catch(() => {});
			await until("the write to begin", () => late.length > before);
			mode = "take";
			await engine.stop();
			return late.at(-1)!;
		};

		// As an earlier pi² left them: nothing says what any token or value was saved for.
		const sites = ["moved", "back", "same", "refused"];
		const programs: [string, string[]][] = [["prog", ["TOKEN"]], ["progback", ["TOKEN"]], ["mixed", ["TOKEN", "EXTRA"]], ["steady", ["TOKEN"]], ["kept", ["TOKEN"]], ["trim", ["TOKEN", "EXTRA"]]];
		writeFileSync(file, JSON.stringify([...sites.map((id) => http(id)), ...programs.map(([id, names]) => listing(id, names))]));
		for (const id of sites) {
			tokens.set(`mcp-${id}`, { type: "api_key", key: `legacy ${id}` });
			listed.add(`mcp-${id}`);
		}
		for (const [id, names] of programs) items.set(account(id), Object.fromEntries(names.map((name) => [name, `legacy ${id}`])));
		let servers = await started(home);
		const server = (id: string) => servers.list().find((s) => s.id === id)!;
		const restart = async (): Promise<number> => {
			await servers.stop();
			const from = requests.length;
			servers = await started(home);
			return from;
		};
		try {
			for (const id of sites) assert.ok(only(id, `Bearer legacy ${id}`, 0), id);
			assert.deepEqual([given("prog"), given("mixed")], [[{ TOKEN: "legacy prog" }], [{ TOKEN: "legacy mixed", EXTRA: "legacy mixed" }]]);
			assert.ok(!readFileSync(file, "utf8").includes("Binding"), "a row and its secret from before are used as they are, and not changed");
			// One value removed: the rest are still given, and are the row's own from then on.
			await servers.removeVariable("trim", "EXTRA");
			assert.deepEqual([given("trim").at(-1), typeof row("trim").variablesBinding], [{ TOKEN: "legacy trim" }, "string"]);
			await servers.stop();
			step("a token or values saved before pi² said what they are for go on being used at the same address or program");

			const landings = [
				await killed((engine) => engine.save({ ...http("moved", { url: url("moved-b") }), token: "late moved" })),
				await killed((engine) => engine.save({ ...http("back", { url: url("back-b") }), token: "late back" })),
				await killed((engine) => engine.setVariable("prog", "TOKEN", "late prog")),
				await killed((engine) => engine.setVariable("progback", "TOKEN", "late progback")),
			];
			const landMixed = await killed((engine) => engine.setVariable("mixed", "TOKEN", "late mixed"));

			servers = await started(home);
			assert.deepEqual(["moved", "back", "same"].map((id) => server(id).tokenNeedsEntry), [true, true, undefined], "marked before the write that was cut off");
			assert.deepEqual([given("prog").at(-1), given("mixed").at(-1)], [{ TOKEN: "legacy prog" }, { TOKEN: "legacy mixed", EXTRA: "legacy mixed" }], "a value never written changes nothing");
			// Saved again: elsewhere, and back where it was; other arguments, and back at the ones it had.
			await servers.save({ ...http("moved", { url: url("moved-c") }), token: "new moved" });
			await servers.save({ ...http("back"), token: "new back" });
			await servers.save({ name: "keyed", transport: "http", url: url("keyed"), token: "new keyed" });
			await servers.save(program("prog", "--other"));
			await servers.setVariable("prog", "TOKEN", "new prog");
			await servers.save(program("progback", "--other"));
			await servers.save(program("progback"));
			await servers.setVariable("progback", "TOKEN", "new progback");
			await servers.setVariable("mixed", "EXTRA", "new mixed");
			await servers.setVariable("steady", "TOKEN", "new steady");
			await servers.save({ name: "added", transport: "stdio", command: process.execPath, args: program("added").args, variables: [{ name: "TOKEN", value: "new added" }, { name: "EXTRA", value: "new added" }] });
			const inUse = (from: number) => {
				assert.deepEqual([sent("moved-c").at(-1), sent("back").at(-1)], ["Bearer new moved", "Bearer new back"]);
				assert.deepEqual([only("same", "Bearer legacy same", from), sent("keyed").at(-1)], [true, "Bearer new keyed"]);
				assert.deepEqual(["prog", "progback", "mixed", "steady", "kept", "trim", "added"].map((id) => given(id).at(-1)), [
					{ TOKEN: "new prog" }, { TOKEN: "new progback" }, { TOKEN: "legacy mixed", EXTRA: "new mixed" }, { TOKEN: "new steady" }, { TOKEN: "legacy kept" }, { TOKEN: "legacy trim" }, { TOKEN: "new added", EXTRA: "new added" },
				]);
			};
			inUse(0);
			const starts = given("added").length;
			inUse(await restart());
			assert.equal(given("added").length, starts + 1, "and after a restart, each is started or asked again with its own");
			step("a token or value saved again after a write was cut off is the one used, after a restart too");

			// The writes land, over the newer ones, with no engine running.
			await servers.stop();
			for (const land of landings) land();
			const before = ["prog", "progback"].map((id) => given(id).length);
			for (let n = 0; n < 2; n++) {
				const from = await restart();
				assert.deepEqual([only("moved-c", "none", from), only("back", "none", from)], [true, true], "asked, with no token");
				assert.deepEqual([only("same", "Bearer legacy same", from), only("keyed", "Bearer new keyed", from), given("steady").at(-1), given("added").at(-1)], [true, true, { TOKEN: "new steady" }, { TOKEN: "new added", EXTRA: "new added" }], "the others are as before");
				assert.deepEqual(["moved", "back"].map((id) => [server(id).tokenNeedsEntry, server(id).hasToken, row(id).tokenUnconfirmed]), [[true, false, true], [true, false, true]]);
				assert.match(server("moved").error!, /Its access token was not sent/);
				assert.deepEqual(["prog", "progback"].map((id) => given(id).length), before, "neither program is started");
				for (const id of ["prog", "progback"]) {
					assert.deepEqual([server(id).variablesUnconfirmed, server(id).variables, row(id).variablesUnconfirmed], [true, [{ name: "TOKEN", set: false }], true], id);
					assert.match(server(id).error!, /It was not started, since pi² cannot tell/);
				}
			}
			assert.deepEqual([tokens.get("mcp-moved")!.key, tokens.get("mcp-back")!.key, items.get(account("prog"))!.TOKEN, items.get(account("progback"))!.TOKEN], ["late moved", "late back", "late prog", "late progback"], "nothing kept is removed");
			step("a write landing after a restart, over a newer token or value, reaches no address and no program, changed or changed back; the others go on");

			// Entered again: used, and after a restart too.
			await servers.save({ ...http("moved", { url: url("moved-c") }), token: "entered moved" });
			await servers.setVariable("prog", "TOKEN", "entered prog");
			await restart();
			assert.deepEqual([sent("moved-c").at(-1), given("prog").at(-1), server("moved").tokenNeedsEntry, server("prog").variablesUnconfirmed], ["Bearer entered moved", { TOKEN: "entered prog" }, undefined, undefined]);
			// One landing as the engine runs, then another value set: the late one is not taken in with it.
			landMixed();
			await servers.setVariable("mixed", "EXTRA", "entered mixed");
			assert.deepEqual([given("mixed").at(-1), server("mixed").variables], [{ EXTRA: "entered mixed" }, [{ name: "TOKEN", set: false }, { name: "EXTRA", set: true }]]);
			assert.equal(items.get(account("mixed"))!.TOKEN, "late mixed", "though it stays kept");
			await servers.removeVariable("mixed", "TOKEN");
			await restart();
			assert.deepEqual([given("mixed").at(-1), items.get(account("mixed"))!.TOKEN], [{ EXTRA: "entered mixed" }, undefined]);
			step("each entered again is used from then on, and a late value is not taken in with one set beside it");

			// A write refused: the token's server stays marked; the value's goes on with the one it had.
			mode = "refuse";
			await assert.rejects(servers.save({ ...http("refused", { url: url("refused-b") }), token: "late refused" }), /The Keychain refused it\./);
			await assert.rejects(servers.setVariable("steady", "TOKEN", "late steady"), /The Keychain refused it\./);
			await assert.rejects(servers.setVariable("kept", "TOKEN", "late kept"), /The Keychain refused it\./);
			mode = "take";
			const from = await restart();
			assert.deepEqual([only("refused", "none", from), server("refused").tokenNeedsEntry, given("steady").at(-1), given("kept").at(-1)], [true, true, { TOKEN: "new steady" }, { TOKEN: "legacy kept" }]);
			step("a write refused leaves a token's server marked, and a value's with the one it had");

			assert.ok(requests.every((request) => !request.authorization?.includes("late ")), "no late token was ever sent");
			assert.deepEqual([sent("moved-b"), sent("back-b"), sent("refused-b")], [[], [], []]);
			assert.ok(programs.every(([id]) => given(id).every((env) => Object.values(env).every((value) => !value.startsWith("late ")))), "nor any late value given");
			const secret = /(?:legacy|late|new|entered) (?:moved|back|same|refused|keyed|prog|mixed|steady|kept|trim|added)/;
			for (const text of [readFileSync(file, "utf8"), JSON.stringify(servers.list()), JSON.stringify(await credentials.list()), logged.join("\n")]) assert.doesNotMatch(text, secret);
			const ids = (JSON.parse(readFileSync(file, "utf8")) as Row[]).flatMap((entry) => [entry.tokenBinding, entry.variablesBinding]).filter((id) => id !== undefined);
			assert.ok(ids.length > 0 && new Set(ids).size === ids.length);
			for (const text of [JSON.stringify(servers.list()), logged.join("\n")]) assert.ok(!/Binding/.test(text) && ids.every((id) => !text.includes(id)), "what the app is sent and the log hold neither id");
			step("no token, value or id is in mcp.json, the index, the log or what the app is sent but the ids in mcp.json");
			await servers.stop();

			// Rows and secrets that do not name each other: one an earlier pi² rewrote, a damaged id, and values with no stamp or a stray one.
			const odd = join(scratch, "late-odd");
			mkdirSync(odd);
			const [first, second] = [randomUUID(), randomUUID()];
			const bound = (id: string, path: string, binding: string) => {
				tokens.set(`mcp-${id}`, { type: "api_key", key: `odd ${id}`, boundTo: { v: 1, url: url(path), binding } });
				listed.add(`mcp-${id}`);
			};
			bound("dropped", "dropped", first);
			bound("elsewhere", "before", first);
			bound("other", "other", second);
			bound("damaged", "damaged", first);
			tokens.set("mcp-plain", { type: "api_key", key: "odd plain" });
			listed.add("mcp-plain");
			items.set(account("unstamped"), { TOKEN: "odd unstamped" });
			await new VariableValues(objects).writeStamped(account("stray"), { TOKEN: "odd stray" }, first, "the value");
			await new VariableValues(objects).writeStamped(account("own"), { TOKEN: "odd own" }, first, "the value");
			writeFileSync(join(odd, "mcp.json"), JSON.stringify([
				http("dropped"), http("elsewhere"), http("other", { tokenBinding: first }), http("damaged", { tokenBinding: 1 }), http("plain", { tokenBinding: first }),
				listing("unstamped", ["TOKEN"], { variablesBinding: first }), listing("stray", ["TOKEN"]), listing("own", ["TOKEN"], { variablesBinding: first }),
			]));
			servers = await started(odd);
			assert.deepEqual(["dropped", "elsewhere", "other", "damaged", "plain"].map((id) => sent(id).at(-1)), ["Bearer odd dropped", "none", "none", "none", "none"]);
			assert.deepEqual(["unstamped", "stray", "own"].map(given), [[], [], [{ TOKEN: "odd own" }]]);
			step("a token goes only where it says, and values only to the row that names their stamp");

			// A restore: a row kept unmarked takes the data folder's id, or its lack of one, since the Keychain is as it was.
			const current = [http("a", { tokenBinding: first }), http("b"), listing("p", ["TOKEN"], { variablesBinding: first }), http("d", { tokenBinding: "damaged" }), listing("q", ["TOKEN"], { variablesBinding: null })];
			const backup = [http("a", { tokenBinding: second }), http("b", { tokenBinding: second }), listing("p", ["TOKEN"]), http("d", { tokenBinding: second }), listing("q", ["TOKEN"], { variablesBinding: second })];
			assert.deepEqual(JSON.parse(guardRestoredMcp(JSON.stringify(current), JSON.stringify(backup), () => true)!), [
				current[0], current[1], current[2], { ...backup[3], tokenUnconfirmed: true }, { ...backup[4], variablesUnconfirmed: true },
			]);
			step("a restored server kept unmarked takes the data folder's id for its token or values, and a damaged one vouches for nothing");
			noAmbient(out);
		} finally {
			mode = "take";
			await servers.stop();
			site.closeAllConnections();
			await new Promise((resolve) => site.close(resolve));
		}
	}

	// ---- In the engine's own process, calling the tools as a conversation would

	{
		const home = join(scratch, "unit");
		mkdirSync(home);
		writeFileSync(join(home, "mcp.json"), JSON.stringify([serverConfig("a", "A"), serverConfig("b", "B"), serverConfig("c", "C")]));
		const credentials = { list: async () => [], read: async () => undefined, modify: async () => {}, delete: async () => {} };
		const servers = new McpServers(home, credentials as never, valuesInMemory() as never);
		const logged: string[] = [];
		servers.log = (...parts) => void logged.push(parts.join(" "));
		const server = (id: string) => servers.list().find((s) => s.id === id)!;
		/** Calls tool `name` of server `id` the way the engine runs a tool, through the extension as it is now. */
		const callTool = async (id: string, name: string, args: object = {}, signal = new AbortController().signal): Promise<string> => {
			const toolName = server(id).tools.find((tool) => tool.name === name)!.toolName;
			const registration = servers.extension().tools!.find((tool) => tool.name === toolName) as any;
			const result = await registration.execute(args, {}, { abortSignal: signal });
			assert.equal(result.isError, false);
			return result.output.map((block: { text: string }) => block.text).join("");
		};
		/** A call left running, to be awaited later: it may fail before then, which is not yet a failure of the test. */
		const startCall = (id: string, name: string, args: object, signal?: AbortSignal): Promise<string> => {
			const running = callTool(id, name, args, signal);
			running.catch(() => {});
			return running;
		};
		try {
			await servers.start();
			for (const id of ["a", "b", "c"]) assert.equal(server(id).status, "connected", server(id).error ?? "");

			// Reconnect, with a call running and the new copy slow to start.
			const [a1] = starts("a");
			const call = hold();
			const held = startCall("a", "hold", call);
			assert.equal(await holding(call.held), a1!.pid);
			writeFileSync(slow("a"), "");
			const reconnected = servers.reconnect("a");
			const a2 = await until("a second copy to start", () => starts("a")[1]);
			assert.equal(server("a").status, "connecting");
			assert.deepEqual(server("a").tools.map((tool) => tool.name), ["env", "hold"], "its tools stay while the new copy starts");
			assert.equal(await callTool("a", "env"), String(a1!.pid), "and a new call meanwhile goes to the copy running");
			rmSync(slow("a"));
			await reconnected;
			assert.equal(server("a").status, "connected");
			assert.equal(await callTool("a", "env"), String(a2.pid), "once it has connected, the new copy answers");
			assert.ok(alive(a1!.pid), "the copy the call is running on is left running");
			writeFileSync(call.gate, "");
			assert.equal(await held, `held by ${a1!.pid}`, "the call finishes on the copy it started on");
			await until("the replaced copy to stop once its call is done", () => !alive(a1!.pid));
			assert.deepEqual(logged, ["MCP server A started again; the copy it replaces stops once its calls are done"]);
			step("Reconnect starts a new copy beside the one running, which finishes its call and then stops");

			// An edit that leaves the server unable to start, with a call running.
			const edited = hold();
			const editedCall = startCall("a", "hold", edited);
			assert.equal(await holding(edited.held), a2.pid);
			await servers.save({ id: "a", name: "A", transport: "stdio", command: join(scratch, "no-such-program"), args: [] });
			assert.equal(server("a").status, "error");
			assert.deepEqual(server("a").tools, [], "a server that failed to start offers no tools");
			assert.ok(alive(a2.pid), "the copy the call is running on is left running");
			writeFileSync(edited.gate, "");
			assert.equal(await editedCall, `held by ${a2.pid}`, "and the call finishes there");
			await until("that copy to stop once its call is done", () => !alive(a2.pid));
			await servers.save(serverConfig("a", "A"));
			assert.equal(server("a").status, "connected");
			step("an edit that fails shows why, and the copy it replaces still finishes its call");

			// Remove, with a call running.
			const [a3] = starts("a").slice(-1);
			const removed = hold();
			const removedCall = startCall("a", "hold", removed);
			assert.equal(await holding(removed.held), a3!.pid);
			logged.length = 0;
			await servers.remove("a");
			await assert.rejects(removedCall, /^Error: The MCP server A was removed while this call was running, so the call was stopped\./);
			await until("the removed server to stop", () => !alive(a3!.pid));
			assert.equal(server("a"), undefined);
			assert.deepEqual(logged, ["MCP server A removed; the call running on it stopped"]);
			step("removing a server stops it at once, and a call running on it is told why");

			// Switch off, with one call on a copy being replaced and another on the copy that replaces it.
			const [b1] = starts("b");
			const first = hold();
			const firstCall = startCall("b", "hold", first);
			assert.equal(await holding(first.held), b1!.pid);
			await servers.reconnect("b");
			const b2 = starts("b")[1]!;
			const second = hold();
			const secondCall = startCall("b", "hold", second);
			assert.equal(await holding(second.held), b2.pid);
			logged.length = 0;
			await servers.save({ ...serverConfig("b", "B"), enabled: false });
			assert.equal(server("b").status, "off");
			for (const call of [firstCall, secondCall]) await assert.rejects(call, /^Error: The MCP server B was switched off while this call was running, so the call was stopped\./);
			await until("both copies to stop", () => !alive(b1!.pid) && !alive(b2.pid));
			assert.deepEqual(logged, ["MCP server B switched off; the 2 calls running on it stopped"]);
			step("switching a server off stops every copy of it at once, the one being replaced too");

			// A replaced copy whose call does not end.
			servers.lingerMs = 1000;
			const [c1] = starts("c");
			const stuck = hold();
			const stuckCall = startCall("c", "hold", stuck);
			assert.equal(await holding(stuck.held), c1!.pid);
			logged.length = 0;
			await servers.reconnect("c");
			assert.equal(server("c").status, "connected");
			await assert.rejects(stuckCall, /^Error: The MCP server C was started again while this call was running, and the call was stopped after 1 second so that the copy it ran on could close\./);
			await until("the replaced copy to stop", () => !alive(c1!.pid));
			assert.equal(await callTool("c", "env"), String(starts("c")[1]!.pid), "the new copy answers");
			assert.deepEqual(logged, ["MCP server C started again; the copy it replaces stops once its calls are done", "MCP server C: the copy it replaced closed after 1 second with a call still running"]);
			step("a replaced copy is stopped after a while even if its call has not ended, and the call is told why");

			// A call on a replaced copy that the conversation stops.
			// Longer than any wait here, so that only the stop can close the copy.
			servers.lingerMs = 24 * 3_600_000;
			const c2 = starts("c")[1]!;
			const stopped = hold();
			const stopping = new AbortController();
			const stoppedCall = startCall("c", "hold", stopped, stopping.signal);
			assert.equal(await holding(stopped.held), c2.pid);
			await servers.reconnect("c");
			assert.ok(alive(c2.pid));
			stopping.abort();
			await assert.rejects(stoppedCall, (error: Error) => error.name === "AbortError", "a call the conversation stopped ends as stopped");
			await until("the replaced copy to stop once its call was stopped", () => !alive(c2.pid));
			step("stopping a call on a replaced copy closes that copy at once");
		} finally {
			await servers.stop();
		}
	}

	// ---- A real engine, driven as the app drives it, with the demo model calling the tools

	const home = join(scratch, "home");
	mkdirSync(home);
	writeFileSync(join(home, "mcp.json"), JSON.stringify([serverConfig("e", "E")]));
	// The engine's whole environment, named here as this process's own is above (#1747): no key, token, proxy, Node option
	// or other setting of the shell that ran the test reaches it, nor the servers it starts. HOME is the real one, through which the
	// test Keychain service is found; PATH the system's own; TMPDIR the temporary folder this test uses, as tmpdir() names it,
	// set even when the shell that ran the test set none; PI2_RUN, when set, so that what started the test can still stop what it leaves. The engine takes
	// changes to what the person set only from its app's connection (#513): this test's connection stands for the app's,
	// as the tests that answer for the person already do (#504), through a stand-in given to this engine alone.
	const environment: NodeJS.ProcessEnv = {
		HOME: process.env.HOME,
		PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
		TMPDIR: tmpdir(),
		PI2_RUN: process.env.PI2_RUN,
		PI2_AWAKE_PROGRAM: awakeStandIn(),
		PI2_AWAKE_POWER: "ac",
		PI2_APP_BUNDLE: standInApp(),
	};
	// Nothing here may reach a model provider or any other host (#1747): the engine refuses, in its own process and from
	// before its first line runs, every connection that is not to 127.0.0.1 or a Unix socket, at the socket, below fetch,
	// the HTTP clients and TLS, before any name is looked up, and writes each refusal down for the checks below.
	const barrier = `import fs from "node:fs";
import net from "node:net";
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
	const first = args[0];
	const options = Array.isArray(first) ? first[0]
		: first !== null && typeof first === "object" ? first
		: typeof first === "string" && !/^\\d+$/.test(first) ? { path: first }
		: { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
	if (typeof options?.path === "string" && options.path !== "") return connect.apply(this, args);
	const host = typeof options?.host === "string" && options.host !== "" ? options.host : "localhost";
	if (host === "127.0.0.1") return connect.apply(this, args);
	const where = host + ":" + String(options?.port);
	fs.appendFileSync(${JSON.stringify(refusedLog)}, where + "\\n");
	process.stderr.write("mcpreconnect.ts: refused a connection off loopback, to " + where + "\\n");
	const error = Object.assign(new Error("mcpreconnect.ts refused a connection off loopback, to " + where), { code: "ECONNREFUSED" });
	process.nextTick(() => this.destroy(error));
	return this;
};`;
	const engine = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(barrier)}`, main], {
		env: { ...environment, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: testKeychain(`dev.pi2.credentials.test-mcpreconnect-${process.pid}`), PI2_LOGIN_SHELL: "off", PI2_DEMO_TOKENS_PER_SECOND: "1000" },
		stdio: ["ignore", "ignore", "inherit"],
	});
	engines.push(engine);
	const client = await EngineClient.connect(engine, home);
	const server = () => (client.events.mcp?.servers ?? []).find((s: { id: string }) => s.id === "e");
	await client.until("the server to connect", () => server()?.status === "connected");
	const toolName = (name: string) => server().tools.find((tool: { name: string }) => tool.name === name).toolName;
	const { id: agent } = await client.call("agents.save", { agent: { name: "Caller", access: "full", mcpServers: ["e"] } });
	const { id: conversation } = await client.call("conversation.create", { agentId: agent });
	await client.call("conversation.open", { id: conversation });
	const results = () => (client.conversations.get(conversation)?.items ?? []).filter((item: { kind: string }) => item.kind === "tool");
	/** Has the demo model call `tool`; `result` is the call's result, once the answer is over. */
	const mcpCall = async (tool: string, args: object = {}): Promise<{ result: Promise<{ text: string; isError: boolean }> }> => {
		const before = results().length;
		await client.call("submit", { id: conversation, text: `/mcp ${tool} ${JSON.stringify(args)}` });
		const result = client.until(`the result of ${tool}`, () => {
			const conv = client.conversations.get(conversation);
			return conv !== undefined && !conv.state.busy && results().length > before && conv.items.at(-1)?.kind === "assistant" ? results().at(-1) : undefined;
		});
		result.catch(() => {}); // awaited later; a failure then is the one reported
		return { result };
	};

	const [e1] = starts("e");
	const reconnectCall = hold();
	const { result: reconnectResult } = await mcpCall(toolName("hold"), reconnectCall);
	assert.equal(await holding(reconnectCall.held), e1!.pid);
	await client.call("mcp.reconnect", { id: "e" });
	await client.until("the server to be connected again", () => server()?.status === "connected" && starts("e").length === 2);
	assert.ok(alive(e1!.pid), "the copy the call is running on is left running");
	writeFileSync(reconnectCall.gate, "");
	const finished = await reconnectResult;
	assert.equal(finished.isError, false, finished.text);
	assert.equal(finished.text, `held by ${e1!.pid}`, "Reconnect in Settings leaves the call to finish");
	await until("the replaced copy to stop", () => !alive(e1!.pid));
	step("Reconnect from the app does not cut off a conversation's call");

	const e2 = starts("e")[1]!;
	const removeCall = hold();
	const { result: removeResult } = await mcpCall(toolName("hold"), removeCall);
	assert.equal(await holding(removeCall.held), e2.pid);
	await client.call("mcp.delete", { id: "e" });
	const cut = await removeResult;
	assert.equal(cut.isError, true);
	assert.match(cut.text, /The MCP server E was removed while this call was running, so the call was stopped\./, "the agent is told why the call ended");
	await until("the removed server to stop", () => !alive(e2.pid));
	step("removing a server in the app ends a conversation's call with a clear answer");

	client.close();
	await stop(engine);
	assert.deepEqual(refusedOffLoopback(), [], "the engine tried to connect off loopback (refused by the test's barrier)");
	step("the engine never tried to connect off loopback");
} finally {
	for (const engine of engines) await stop(engine);
	// Before `scratch` goes: a refusal fails the run, after an assertion failed or a refusal was swallowed too.
	const refused = refusedOffLoopback();
	if (refused.length > 0) {
		process.stderr.write(`mcpreconnect.ts: refused connections off loopback, to ${refused.join(", ")}. Nothing in this test may reach a provider.\n`);
		process.exitCode = 1;
	}
	const reached = socketPathFor(join(scratch, "home"));
	if (reached !== join(scratch, "home", "engine.sock")) rmSync(join(reached, ".."), { force: true });
	// A test server left running by a check that failed part-way ends by itself once its stdin closes: when the McpServers
	// above are stopped, the engine stopped above exits, or this process does. None is signalled by a number written down.
	// It ends too once its connection to this test closes, here, should something still hold its stdin.
	for (const { socket } of lives.values()) socket.destroy();
	livesServer.close();
	rmSync(scratch, { recursive: true, force: true });
}

console.log("mcpreconnect: ok (reconnecting, editing, removing or switching off an MCP server with a call running)");
