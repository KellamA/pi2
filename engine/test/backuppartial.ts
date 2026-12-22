// A backup cut off part way (#792): its `.partial` is removed at the next start and before the next backup into the same
// folder, never while something is writing it, and never restored from; the Storage page is told it did not finish.
//
// Real engines on a throwaway data folder and Keychain service, the stand-in app (a backup is the person's to ask for,
// #504), and the gate that holds a copy once its folder is made (`PI2_BACKUP_GATE`). In the chosen folder beforehand:
// a `.partial` whose owner file names this test's own process (alive, another data folder's: kept), one whose owner has
// ended and one with no owner file (removed before the next backup there), and a folder of the person's own without the
// mark (kept). Then: a backup held at the gate and the engine killed there; the next start removes that copy at once,
// says the last backup did not finish and lists nothing; a copy with its manifest but cut off is refused by restore;
// two backups into the same folder at once, the second started while the first is held, each leaving the other's copy
// alone; both whole, and the page's line gone.
//
// Then restores of synthetic backups into throwaway data folders, with no engine and no key (#1747): `endpoints.json`
// put in place with every endpoint marked `keyRestored` whose key the data folder did not vouch for at the same address
// and API (moved, API changed, removed, restored-marked, stored twice or malformed on either side, under an id pi² does
// not give), and `keyUnconfirmed` where either side held a failed save's mark or a damaged one; `mcp.json` with the
// HTTP server whose address changed marked and the unchanged one kept while the backup's index lists its token; through repeated restores, a missing, damaged or
// unreadable file in the data folder, and a backup file that cannot be read (nothing moved). A backup's guarded file
// that is not a whole list (cut off, data or another list after it, no list) is refused before anything is staged or
// moved, by its name alone, never written in part; every part of what is put in place that reads at all reads as the
// whole list; blanks alone, and whole lists with damaged rows (guarded), restore. A
// file, folder or link a restore cut off left under the names restores stage under, or under the name of the folder
// what was there is moved to, is left as it was and not followed; a restore in the same second as another moves into a
// folder of its own; one cut off after the move leaves nothing in place or staged, and the next vouches for nothing;
// with stand-ins for the disk, a file, folder or link appearing under a guarded file's name, with hard links or without,
// is left as it was, and without them a write cut off leaves its own file empty, removes nothing by name and leaves what
// took its place as it was. Then the same through Providers, keys in memory, a stand-in server on 127.0.0.1, this process
// fenced to loopback as the engines are and its environment a synthetic one with no provider's key or setting: an endpoint
// restored to an address its key was not given for, whose key's entry again failed, stays held back through a restore
// again, one whose write was cut off and the retry after it, and one with no key works at its restored address. A
// program restored with another command or arguments is marked not to be given its variables' values, and a tool server
// keeps that it was added without a token only where the data folder has the same row so. A model added by hand, restored
// in `added-models.json` with a stale address, headers and request settings and based on a model the catalog no longer
// has, is built by a Providers opened afresh on a stand-in catalog's address and headers alone, or held when no model
// of that catalog speaks its API; no request is made.

import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, createModels, createProvider, InMemoryCredentialStore, type Model } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { OWNER, RECORD, restoreBackup } from "../src/backup.ts";
import { Providers } from "../src/providers.ts";
import { awakeStandIn, EngineClient, standInApp, stop, testKeychain, until } from "./patience.ts";

const main = join(import.meta.dirname, "..", "src", "main.ts");
const work = realpathSync(mkdtempSync(join(tmpdir(), "pi2-backup-partial-")));
const home = join(work, "home");
const chosen = join(work, "chosen");
mkdirSync(home);
mkdirSync(chosen);
const gate = join(work, "backup-gate");
// Registered, so its items go when the test exits, by a signal too, through patience.ts's bounded clean-up alone.
const service = testKeychain(`dev.pi2.credentials.test-backup-partial-${process.pid}`);
const engines: ChildProcess[] = [];
// The engines' whole environment, named here rather than inherited (#1747): no key, token, proxy, Node option or other
// setting of the shell that ran the test reaches them. HOME is the real one, through which the test Keychain service is
// found; PATH the system's own; TMPDIR this process's, so that the engine's socket and scratch folders are where this
// test looks; PI2_RUN, when set, so that what started the test can still stop what it leaves. The stand-in app and the
// awake stand-in go to the engines alone.
const environment: NodeJS.ProcessEnv = {
	HOME: process.env.HOME,
	PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
	TMPDIR: process.env.TMPDIR,
	PI2_RUN: process.env.PI2_RUN,
	PI2_AWAKE_PROGRAM: awakeStandIn(),
	PI2_AWAKE_POWER: "ac",
	PI2_APP_BUNDLE: standInApp(),
};

// Nothing here may reach a model provider or any other host (#1747): each engine refuses, in its own process and from
// before its first line runs, every connection that is not to 127.0.0.1 or a Unix socket, at the socket, below fetch,
// the HTTP clients and TLS, before any name is looked up, so a redirect elsewhere is refused too. This process installs
// the same barrier in itself below, before the Providers it opens on its own fixtures. Each refusal is written down, so
// the test fails naming where, even when the engine or Providers catches it and carries on.
const refusedLog = join(work, "refused-off-loopback.log");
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
	process.stderr.write("backuppartial.ts: refused a connection off loopback, to " + where + "\\n");
	const error = Object.assign(new Error("backuppartial.ts refused a connection off loopback, to " + where), { code: "ECONNREFUSED" });
	process.nextTick(() => this.destroy(error));
	return this;
};`;

/** Where the barrier refused a connection off loopback, in every engine of this test and in this process so far. */
function refusedOffLoopback(): string[] {
	try {
		return readFileSync(refusedLog, "utf8").split("\n").filter((line) => line !== "");
	} catch {
		return [];
	}
}

// Before `work` is removed below: a refusal anywhere fails the run, after an assertion failed or a refusal was swallowed.
process.prependListener("exit", () => {
	const refused = refusedOffLoopback();
	if (refused.length === 0) return;
	process.stderr.write(`backuppartial.ts: refused connections off loopback, to ${refused.join(", ")}. Nothing in this test may reach a provider.\n`);
	process.exitCode = 1;
});
// A fallback for an exit that did not wait for the engines (a signal, process.exit): put first, before patience.ts's
// listeners remove the test Keychain service's items, so that no engine of this test is still running then. Only the
// handles of engines this test started and that have not ended are signalled, never a pid kept by number.
process.prependListener("exit", () => {
	for (const engine of engines) if (engine.exitCode === null && engine.signalCode === null) engine.kill("SIGKILL");
});
process.on("exit", () => {
	rmSync(work, { recursive: true, force: true });
});

// The same barrier in this process, fail-closed: whatever a Providers opened below on the test's own fixtures asks for,
// at whatever address a catalog, an endpoint or a redirect names, reaches 127.0.0.1 or a Unix socket alone (#1747).
const unfenced = Socket.prototype.connect;
await import(`data:text/javascript,${encodeURIComponent(barrier)}`);
assert.notEqual(Socket.prototype.connect, unfenced, "this process's own connections are fenced to loopback before any fixture");

/**
 * Replaces this process's environment with a synthetic one until the function it answers is called, which puts the real
 * one back (#1747): no provider's key, token, proxy or other setting of the shell that ran the test reaches a Providers
 * opened meanwhile, nor any file found through HOME, which names an empty folder of the test's own. The real one is put
 * back first at exit too, so that patience.ts's clean-up of the test Keychain service runs with it whatever happened.
 */
function syntheticEnvironment(): () => void {
	const real = { ...process.env };
	const fixtureHome = join(work, "fixture-home");
	mkdirSync(fixtureHome, { recursive: true });
	const become = (values: NodeJS.ProcessEnv) => {
		for (const name of Object.keys(process.env)) delete process.env[name];
		for (const [name, value] of Object.entries(values)) if (value !== undefined) process.env[name] = value;
	};
	const restore = () => {
		process.removeListener("exit", restore);
		become(real);
	};
	process.prependListener("exit", restore);
	become({ HOME: fixtureHome, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR: real.TMPDIR });
	return restore;
}

function step(name: string): void {
	console.log(`ok  ${name}`);
}

function start(): ChildProcess {
	const log = openSync(join(home, "engine.log"), "a");
	const engine = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(barrier)}`, main], {
		env: { ...environment, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: service, PI2_LOGIN_SHELL: "off", PI2_CARRY_NEVER: "1", PI2_BACKUP_GATE: gate },
		stdio: ["ignore", log, log],
	});
	closeSync(log);
	engines.push(engine);
	return engine;
}

const partials = () => readdirSync(chosen).filter((name) => name.endsWith(".partial")).sort();
/** The folders in `chosen` a restore would take: whole backups, with their manifest. */
const listed = () => readdirSync(chosen).filter((name) => !name.endsWith(".partial") && existsSync(join(chosen, name, "manifest.json"))).sort();
const held = () => until("the backup held at the gate", () => existsSync(`${gate}.started`));

// ---- The chosen folder beforehand

const othersLive = "pi2-backup-20000101-000000.partial";
const ownerGone = "pi2-backup-20000101-000001.partial";
const noOwner = "pi2-backup-20000101-000002.partial";
const theirs = "pi2-backup-kept-by-hand";
const ended = spawnSync(process.execPath, ["-e", ""]).pid!;
for (const [name, owner] of [[othersLive, { pid: process.pid, home: join(work, "another") }], [ownerGone, { pid: ended, home: join(work, "another") }], [noOwner, null]] as const) {
	mkdirSync(join(chosen, name));
	writeFileSync(join(chosen, name, "session.sqlite"), "");
	if (owner !== null) writeFileSync(join(chosen, name, OWNER), JSON.stringify(owner));
}
mkdirSync(join(chosen, theirs));

// The engines' part. However it ends, by a throw too, every engine it started has exited, stopped by its own handle and
// waited for, before anything after it runs and before the test's exit removes its Keychain service's items (#1747).
try {
	// ---- A backup killed part way

	writeFileSync(gate, "");
	let engine = start();
	let client = await EngineClient.connect(engine, home);
	assert.deepEqual((await client.call("engine.info")).backup, { unfinished: null }, "nothing to say on a new data folder");
	const killed = client.call("backup.create", { directory: chosen });
	killed.catch(() => {});
	await held();
	const cut = partials().filter((name) => ![othersLive, ownerGone, noOwner].includes(name));
	assert.equal(cut.length, 1, "the copy being made, marked .partial");
	assert.deepEqual(JSON.parse(readFileSync(join(chosen, cut[0]!, OWNER), "utf8")), { pid: engine.pid, home }, "with its owner inside");
	assert.deepEqual(partials(), [cut[0]!, othersLive].sort(), "the partials with no live writer removed before it began");
	assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(home, RECORD), "utf8")).running), [join(chosen, cut[0]!)], "and on the data folder's record");
	engine.kill("SIGKILL");
	await stop(engine);
	client.close();
	rmSync(gate);
	rmSync(`${gate}.started`);
	assert.ok(existsSync(join(chosen, cut[0]!)), "left behind by the kill");
	step("a backup into a chosen folder, killed part way, leaves its .partial with its owner, on the record");

	// ---- The next start removes it, and says the last backup did not finish

	engine = start();
	client = await EngineClient.connect(engine, home);
	assert.ok(!existsSync(join(chosen, cut[0]!)), "removed as the engine started");
	assert.ok(readFileSync(join(home, "engine.log"), "utf8").includes(`backup: removed the unfinished copy ${join(chosen, cut[0]!)}`), "and said in the log");
	assert.ok(existsSync(join(chosen, othersLive)), "another live process's copy stays");
	assert.ok(existsSync(join(chosen, theirs)), "a folder without the mark stays");
	assert.deepEqual(listed(), [], "no backup to offer");
	const status = (await client.call("engine.info")).backup;
	assert.equal(status.unfinished.folder, chosen);
	assert.equal(status.unfinished.reason, null, "the engine stopped while making it");
	assert.equal(typeof status.unfinished.startedAt, "number");
	assert.deepEqual(JSON.parse(readFileSync(join(home, RECORD), "utf8")).running, {}, "nothing left on the record");
	step("the next start removes it, lists no backup, and the Storage page is told the last backup did not finish");

	// ---- A copy cut off after its manifest is never restored

	{
		const fake = join(work, "pi2-backup-20000101-000003.partial");
		mkdirSync(fake);
		writeFileSync(join(fake, "session.sqlite"), "");
		writeFileSync(join(fake, "manifest.json"), JSON.stringify({ app: "pi2", format: 1, createdAt: 0 }));
		const elsewhere = join(work, "restore-home");
		mkdirSync(elsewhere);
		assert.throws(() => restoreBackup(elsewhere, fake), /did not finish/);
		const renamed = join(work, "renamed-by-hand");
		mkdirSync(renamed);
		for (const name of ["session.sqlite", "manifest.json"]) writeFileSync(join(renamed, name), readFileSync(join(fake, name)));
		writeFileSync(join(renamed, OWNER), JSON.stringify({ pid: 1, home }));
		assert.throws(() => restoreBackup(elsewhere, renamed), /did not finish/, "nor one renamed with its owner file still inside");
		assert.deepEqual(readdirSync(elsewhere), [], "and nothing moved");
	}
	step("a copy cut off after its manifest is refused by restore, by its name or its owner file");

	// ---- Two backups into the same folder at once: neither removes the other's copy

	writeFileSync(gate, "");
	const first = client.call("backup.create", { directory: chosen });
	await held();
	const firstPartial = partials().find((name) => name !== othersLive)!;
	assert.deepEqual(partials(), [firstPartial, othersLive].sort());
	rmSync(`${gate}.started`);
	// A second of its own, so that its folder has a name of its own.
	await until("the next second", () => partialName() !== firstPartial);
	const second = client.call("backup.create", { directory: chosen });
	await held();
	assert.equal(partials().length, 3, "the first's copy left alone by the second's tidying, beside its own");
	assert.ok(existsSync(join(chosen, firstPartial)));
	rmSync(gate);
	const made = [(await first).path, (await second).path];
	for (const path of made) {
		assert.ok(existsSync(join(path, "manifest.json")) && existsSync(join(path, "session.sqlite")), `${path} whole`);
		assert.ok(!existsSync(join(path, OWNER)), "with no owner file left in it");
	}
	assert.deepEqual(listed(), made.map((path) => path.slice(chosen.length + 1)).sort(), "both backups there");
	assert.deepEqual(partials(), [othersLive], "and no copy of this engine's left");
	assert.deepEqual((await client.call("engine.info")).backup, { unfinished: null }, "the page's line gone once a backup is whole");
	client.close();
	await stop(engine);
	step("two backups into one folder at once each leave the other's copy alone, and both finish");
	assert.deepEqual(refusedOffLoopback(), [], "no engine tried to connect off loopback (refused by the test's barrier)");
	step("no engine, at either start, tried to connect off loopback");
} finally {
	// Each still running (none, when all went well) ended by its own handle, at once: a graceful stop could wait on a
	// backup held at the gate.
	await Promise.all(engines.map((one) => stop(one, "SIGKILL")));
}

// ---- A restore keeps each endpoint's key to the address it was given for (#1747)

{
	const restores = join(work, "restores");
	mkdirSync(restores);
	let made = 0;
	const server = (id: string, url: string) => ({ id, name: id, transport: "http", url, enabled: true });
	const program = { id: "program", name: "program", transport: "stdio", command: "tool", args: [], enabled: true };
	const mcpNow = [server("same-server", "https://tools.invalid/mcp"), server("moved-server", "https://moved-now.invalid/mcp"), program];
	const mcpThen = [server("same-server", "https://tools.invalid/mcp"), server("moved-server", "https://moved-then.invalid/mcp"), program];
	const serversIn = (folder: string): unknown[] => JSON.parse(readFileSync(join(folder, "mcp.json"), "utf8"));
	const serversMarked = (marked: (id: string) => boolean) => mcpThen.map((one) => marked(one.id) ? { ...one, tokenUnconfirmed: true } : one);
	const write = (folder: string, name: string, value: unknown) => {
		if (value !== undefined) writeFileSync(join(folder, name), typeof value === "string" ? value : JSON.stringify(value));
	};
	/** A backup folder of the test's own: its manifest, a database and settings that are only text, `endpoints.json` and `mcp.json`. */
	const backupOf = (endpoints: unknown, servers: unknown = mcpThen) => {
		const folder = join(restores, `backup-${++made}`);
		mkdirSync(folder);
		writeFileSync(join(folder, "manifest.json"), JSON.stringify({ app: "pi2", format: 1, createdAt: 0 }));
		writeFileSync(join(folder, "session.sqlite"), `the backup's database ${made}`);
		writeFileSync(join(folder, "settings.json"), `{"from":${made}}`);
		// An index that lists no endpoint's key, whatever the Keychain holds: it is not what decides (#1747). It lists the
		// unchanged tool server's token, without which that server is marked too (below).
		writeFileSync(join(folder, "credentials.json"), JSON.stringify({ "mcp-same-server": "api_key" }));
		write(folder, "endpoints.json", endpoints);
		write(folder, "mcp.json", servers);
		return folder;
	};
	/** A data folder of the test's own, holding `endpoints.json` and `mcp.json` as given (undefined: none). */
	const homeWith = (endpoints: unknown, servers: unknown = mcpNow) => {
		const folder = join(restores, `home-${++made}`);
		mkdirSync(folder);
		writeFileSync(join(folder, "session.sqlite"), "the database before");
		write(folder, "endpoints.json", endpoints);
		write(folder, "mcp.json", servers);
		return folder;
	};
	const row = (id: string, address: string, extra: object = {}) => ({ id, name: id, baseUrl: `https://${address}.invalid/v1`, api: "openai-completions", models: [{ id: "m" }], ...extra });
	const endpointsIn = (folder: string): unknown[] => JSON.parse(readFileSync(join(folder, "endpoints.json"), "utf8"));
	/** The backup's rows as they should be restored: each with the mark `kind` names for its id, or as it was. */
	const expected = (rows: unknown[], kind: (id: string) => "restored" | "unconfirmed" | undefined) =>
		rows.map((one) => {
			if (typeof one !== "object" || one === null) return one;
			const mark = kind(String((one as { id?: unknown }).id));
			return mark === "restored" ? { ...one, keyRestored: true } : mark === "unconfirmed" ? { ...one, keyUnconfirmed: true } : one;
		});

	const now = [
		row("custom-same", "same"),
		row("custom-moved", "moved-now"),
		row("custom-marked-now", "marked-now", { keyUnconfirmed: true }),
		row("custom-marked-then", "marked-then"),
		row("custom-twice-now", "twice-now"),
		row("custom-twice-now", "twice-now"),
		row("custom-broken-now", "broken-now", { api: "carrier-pigeon" }),
		row("custom-twice-then", "twice-then"),
		row("custom-broken-then", "broken-then"),
		row("anthropic", "not-anthropic"),
		row("custom-styled", "styled"),
		row("custom-damaged-now", "damaged-now", { keyRestored: "yes" }),
		row("custom-restored-then", "restored-then"),
		row("custom-damaged-then", "damaged-then"),
	];
	const then = [
		row("custom-same", "same"),
		row("custom-moved", "moved-then"),
		row("custom-gone", "gone"),
		row("custom-marked-now", "marked-now"),
		row("custom-marked-then", "marked-then", { keyUnconfirmed: true }),
		row("custom-twice-now", "twice-now"),
		row("custom-broken-now", "broken-now"),
		row("custom-twice-then", "twice-then"),
		row("custom-twice-then", "twice-then-b"),
		row("custom-broken-then", "broken-then", { models: "none" }),
		row("anthropic", "not-anthropic"),
		row("custom-forged", "forged", { keyUnconfirmed: false }),
		row("custom-styled", "styled", { api: "anthropic-messages" }),
		row("custom-damaged-now", "damaged-now"),
		row("custom-restored-then", "restored-then", { keyRestored: true }),
		row("custom-damaged-then", "damaged-then", { keyRestored: 1 }),
		{ name: "no id", baseUrl: "https://no-id.invalid/v1" },
		"a stray line",
		42,
		null,
	];
	const backup = backupOf(then);
	// A failed save's mark or a damaged one, in the backup or in the data folder: nothing at all is sent.
	const unconfirmedThen = new Set(["custom-marked-then", "custom-forged", "custom-damaged-then"]);
	const unconfirmed = new Set([...unconfirmedThen, "custom-marked-now", "custom-damaged-now"]);
	const kinds = (id: string) => id === "custom-same" ? undefined : unconfirmed.has(id) ? "unconfirmed" as const : "restored" as const;
	const onlySame = expected(then, kinds);
	const onlySameServer = serversMarked((id) => id === "moved-server");

	const restoreHome = homeWith(now);
	const before = readFileSync(join(restoreHome, "endpoints.json"), "utf8");
	const aside = restoreBackup(restoreHome, backup);
	assert.deepEqual(endpointsIn(restoreHome), onlySame, "only the endpoint at the address and API it had keeps its key");
	assert.deepEqual(serversIn(restoreHome), onlySameServer, "only the tool servers at the destination they had keep their token");
	assert.equal(readFileSync(join(aside, "endpoints.json"), "utf8"), before, "what was there is set aside as it was");
	assert.equal(readFileSync(join(aside, "mcp.json"), "utf8"), JSON.stringify(mcpNow));
	assert.equal(readFileSync(join(restoreHome, "session.sqlite"), "utf8"), "the backup's database 1", "the rest restored as it was");
	assert.equal(readFileSync(join(restoreHome, "settings.json"), "utf8"), '{"from":1}');
	assert.equal(readFileSync(join(restoreHome, "credentials.json"), "utf8"), JSON.stringify({ "mcp-same-server": "api_key" }));
	for (const name of ["endpoints.json.restoring", "mcp.json.restoring"]) assert.ok(!existsSync(join(restoreHome, name)), "nothing left beside them");
	step("a restore marks every endpoint and tool server whose secret the data folder did not vouch for at the same destination, and keeps the rest");

	restoreBackup(restoreHome, backup);
	assert.deepEqual(endpointsIn(restoreHome), onlySame, "restored again: the same");
	assert.deepEqual(serversIn(restoreHome), onlySameServer);
	const again = backupOf(readFileSync(join(restoreHome, "endpoints.json"), "utf8"), readFileSync(join(restoreHome, "mcp.json"), "utf8"));
	restoreBackup(restoreHome, again);
	assert.deepEqual(endpointsIn(restoreHome), onlySame, "a backup of a restored folder keeps its marks");
	assert.deepEqual(serversIn(restoreHome), onlySameServer);
	const stripped = then.map((one) => {
		if (typeof one !== "object" || one === null) return one;
		const { keyUnconfirmed: _unconfirmed, keyRestored: _restored, ...rest } = one as Record<string, unknown>;
		return rest;
	});
	restoreBackup(restoreHome, backupOf(stripped));
	assert.deepEqual(endpointsIn(restoreHome), expected(stripped, kinds), "a mark the data folder holds is kept when the backup's row has none");
	assert.deepEqual(serversIn(restoreHome), onlySameServer);
	const vouched = homeWith([row("custom-same", "same")]);
	const sameOnly = JSON.stringify([row("custom-same", "same")]);
	restoreBackup(vouched, backupOf(sameOnly));
	assert.equal(readFileSync(join(vouched, "endpoints.json"), "utf8"), sameOnly, "a backup that needs no mark is put back byte for byte");
	step("repeated restores, and restores of a restored folder's backup, carry every mark");

	const all = expected(then, (id) => unconfirmedThen.has(id) ? "unconfirmed" : "restored");
	for (const [what, endpoints] of [["no file", undefined], ["a damaged file", '[{"id":"custom-same"'], ["a file that is not a list", JSON.stringify({ 0: now[0] })]] as const) {
		const home = homeWith(endpoints);
		restoreBackup(home, backup);
		assert.deepEqual(endpointsIn(home), all, `${what} in the data folder vouches for no key`);
	}
	{
		const home = homeWith(undefined);
		mkdirSync(join(home, "endpoints.json"));
		restoreBackup(home, backup);
		assert.deepEqual(endpointsIn(home), all, "nor one that cannot be read");
	}
	step("a data folder's file missing, damaged or unreadable vouches for nothing");

	{
		// A backup's guarded file that is not a whole list would be put back by its guard as it was, unmarked, and a write of
		// it cut off could leave a part that reads as one: a list followed by more, or by another. Refused before anything.
		const list = JSON.stringify(then);
		const servers = JSON.stringify(mcpThen);
		const malformed = (whole: string) => [
			["cut off", whole.slice(0, whole.length - 3)],
			["data after the list", `${whole}garbage`],
			["a bracket after the list", `${whole}]`],
			["a second list after it", `${whole}\n${whole}`],
			["a comma after it", `${whole},`],
			["an object", JSON.stringify({ 0: JSON.parse(whole)[0] })],
			["null", "null"],
			["a number", "42"],
			["a string", JSON.stringify(whole)],
			["not JSON", "custom-same garbage"],
		] as const;
		let writes = 0;
		const counted = (fd: number, text: string) => {
			writes++;
			writeFileSync(fd, text);
		};
		const cases = [
			...malformed(list).map(([what, text]) => ["endpoints.json", what, backupOf(text)] as const),
			...malformed(servers).map(([what, text]) => ["mcp.json", what, backupOf(then, text)] as const),
		];
		for (const [name, what, from] of cases) {
			const home = homeWith(now);
			const listedBefore = readdirSync(home).sort();
			const files = listedBefore.map((file) => readFileSync(join(home, file), "utf8"));
			assert.throws(() => restoreBackup(home, from, { link: () => { throw Object.assign(new Error("ENOTSUP: stand-in"), { code: "ENOTSUP" }); }, write: counted }), (error: Error) => {
				assert.equal(error.message, `That backup's ${name} is damaged, so the backup cannot be restored. Nothing in the data folder was changed.`, `${name}, ${what}`);
				return true;
			});
			assert.deepEqual(readdirSync(home).sort(), listedBefore, `${name}, ${what}: nothing moved, staged or set aside`);
			assert.deepEqual(listedBefore.map((file) => readFileSync(join(home, file), "utf8")), files, `${name}, ${what}: nothing written`);
		}
		assert.equal(writes, 0, "no part of a malformed file was ever written");

		// What is put in place is a whole list, of which no part a cut-off write leaves reads as a list other than the whole.
		const staged: string[] = [];
		const keep = (fd: number, text: string) => {
			staged.push(text);
			writeFileSync(fd, text);
		};
		const noLinks = () => {
			throw Object.assign(new Error("ENOTSUP: stand-in"), { code: "ENOTSUP" });
		};
		restoreBackup(homeWith(now), backupOf(`${list}\n`, `\t${servers}\r\n`), { link: noLinks, write: keep });
		assert.equal(staged.length, 2, "a list with blanks around it is restored");
		for (const text of staged) {
			const whole: unknown = JSON.parse(text);
			for (let end = 0; end < text.length; end++) {
				let part: unknown;
				try {
					part = JSON.parse(text.slice(0, end));
				} catch {
					continue;
				}
				assert.deepEqual(part, whole, `the first ${end} characters read only as the whole list`);
			}
		}

		// Blanks alone, as a cut-off write leaves a file, load nothing, and no part of them anything: restored as they are.
		for (const blank of ["", "\n", " \t\r\n"]) {
			const home = homeWith(now);
			restoreBackup(home, backupOf(blank, blank));
			assert.equal(readFileSync(join(home, "endpoints.json"), "utf8"), blank, "an empty backup file is put back as it was");
			assert.equal(readFileSync(join(home, "mcp.json"), "utf8"), blank);
			assert.ok(!readdirSync(home).some((name) => name.startsWith(".restoring-")), "nothing left staged");
		}
		// A whole list holding rows that are damaged stays restorable, each row guarded as before.
		const home = homeWith(now);
		restoreBackup(home, backupOf(JSON.stringify(then), JSON.stringify([...mcpThen, "a stray line", 7, null])));
		assert.deepEqual(endpointsIn(home), onlySame, "damaged rows in a whole list are guarded");
		assert.deepEqual(serversIn(home), [...onlySameServer, "a stray line", 7, null]);
	}
	step("a backup's guarded file cut off, with more after its list, or no list is refused before anything moves; blanks and whole lists restore");

	{
		const home = homeWith(now);
		const unreadable = backupOf(undefined);
		mkdirSync(join(unreadable, "endpoints.json"));
		const listedBefore = readdirSync(home).sort();
		assert.throws(() => restoreBackup(home, unreadable), /EISDIR|illegal operation on a directory/);
		assert.deepEqual(readdirSync(home).sort(), listedBefore, "nothing moved");
		assert.equal(readFileSync(join(home, "endpoints.json"), "utf8"), before);
		assert.equal(readFileSync(join(home, "session.sqlite"), "utf8"), "the database before");
	}
	step("a backup file that cannot be read moves nothing");

	/** The names a restore stages under: a folder of its own, made new, gone once it ends. */
	const staging = (folder: string) => readdirSync(folder).filter((name) => name.startsWith(".restoring-"));
	/** Something of the test's own under `path`: a file, a folder with a file in it, or a link to a file outside. */
	const theirs = "not the restore's";
	const plant = (path: string, kind: "a file" | "a folder" | "a link") => {
		const outside = join(restores, `outside-${++made}`);
		writeFileSync(outside, theirs);
		if (kind === "a file") writeFileSync(path, theirs);
		else if (kind === "a folder") {
			mkdirSync(path);
			writeFileSync(join(path, "inside"), theirs);
		} else symlinkSync(outside, path);
		return () => {
			if (kind === "a file") assert.equal(readFileSync(path, "utf8"), theirs, `${path}: the file there is not written over`);
			else if (kind === "a folder") assert.deepEqual([readdirSync(path), readFileSync(join(path, "inside"), "utf8")], [["inside"], theirs], `${path}: nor the folder written into or removed`);
			else assert.ok(lstatSync(path).isSymbolicLink() && readlinkSync(path) === outside, `${path}: nor the link removed`);
			assert.equal(readFileSync(outside, "utf8"), theirs, `${path}: nor followed`);
		};
	};
	for (const kind of ["a file", "a folder", "a link"] as const) {
		// What an older restore cut off left under the names it wrote to, and one of this restore's kind cut off.
		const home = homeWith(now);
		const checks = ["endpoints.json.restoring", "mcp.json.restoring", ".restoring-cut"].map((name) => plant(join(home, name), kind));
		const aside = restoreBackup(home, backup);
		assert.deepEqual(endpointsIn(home), onlySame, `${kind} left by a restore cut off changes nothing of the next`);
		assert.deepEqual(serversIn(home), onlySameServer);
		for (const name of ["endpoints.json", "mcp.json"]) assert.equal(statSync(join(home, name)).mode & 0o777, 0o600, `${name} the owner's alone`);
		assert.equal(readFileSync(join(aside, "endpoints.json"), "utf8"), before);
		for (const check of checks) check();
		assert.deepEqual(staging(home), [".restoring-cut"], "and nothing of its own left");
	}
	step("what a restore cut off left, a file, a folder or a link, is left as it was, and the next restore stages under a name of its own");

	{
		// The same second, a name already taken by something else, and a retry at once: each old copy in a folder of its own.
		const at = new Date(2001, 1, 3, 4, 5, 6);
		const base = `before-restore-${stampOf(at)}`;
		const home = homeWith(now);
		const checks = [plant(join(home, base), "a link"), plant(join(home, `${base}-2`), "a folder"), plant(join(home, `${base}-3`), "a file")];
		const first = restoreBackup(home, backup, { at });
		assert.equal(first, join(home, `${base}-4`), "the first name not taken");
		assert.equal(readFileSync(join(first, "endpoints.json"), "utf8"), before);
		assert.equal(readFileSync(join(first, "session.sqlite"), "utf8"), "the database before");
		const second = restoreBackup(home, backupOf(sameOnly), { at });
		assert.equal(second, join(home, `${base}-5`), "a retry in the same second has a folder of its own");
		assert.deepEqual(endpointsIn(second), onlySame, "holding what the first restore put in place");
		assert.equal(readFileSync(join(second, "session.sqlite"), "utf8"), "the backup's database 1");
		assert.equal(readFileSync(join(first, "endpoints.json"), "utf8"), before, "and the first's old copy kept apart, as it was");
		assert.equal(readFileSync(join(first, "session.sqlite"), "utf8"), "the database before");
		for (const check of checks) check();
		assert.deepEqual(staging(home), []);
		const atOnce = [restoreBackup(home, backup), restoreBackup(home, backup)];
		assert.notEqual(atOnce[0], atOnce[1], "two restores now, in the same second or not, never share a folder");
	}
	step("a restore in the same second as another, or whose folder's name is taken, moves what was there into a folder made new");

	{
		// Cut off once what was there is moved: a backup whose database cannot be copied fails after the move.
		const home = homeWith(now);
		const cutOff = backupOf(then);
		rmSync(join(cutOff, "session.sqlite"));
		mkdirSync(join(cutOff, "session.sqlite"));
		assert.throws(() => restoreBackup(home, cutOff), /EISDIR|directory/);
		assert.ok(!existsSync(join(home, "endpoints.json")), "a restore that fails part way leaves no endpoints in place");
		assert.ok(!existsSync(join(home, "mcp.json")), "nor tool servers");
		assert.deepEqual(staging(home), [], "and none of what it staged");
		const cutAside = readdirSync(home).find((name) => name.startsWith("before-restore-"))!;
		assert.equal(readFileSync(join(home, cutAside, "endpoints.json"), "utf8"), before, "what was there set aside");
		const aside = restoreBackup(home, backup);
		assert.notEqual(aside, join(home, cutAside), "restored again at once, into a folder of its own");
		assert.deepEqual(endpointsIn(home), all, "restored again after it, nothing is vouched for");
		assert.deepEqual(serversIn(home), serversMarked(() => true), "no tool server either");
	}
	step("a restore cut off after the move leaves nothing unguarded in place, and one after it vouches for nothing");

	{
		// Stand-ins for a disk, none real: hard links that work after something appeared under the name, that the disk does
		// not have, and a write that fails part way.
		const failure = (code: string) => Object.assign(new Error(`${code}: stand-in`), { code });
		const noLinks = () => {
			throw failure("ENOTSUP");
		};
		/** A link that finds `kind` put under the endpoints' name first, then does as `then` does. */
		const appearing = (kind: "a file" | "a folder" | "a link", then: (existing: string, path: string) => void, checks: (() => void)[]) =>
			(existing: string, path: string) => {
				if (path.endsWith("/endpoints.json")) checks.push(plant(path, kind));
				then(existing, path);
			};
		const failedPartWay = (home: string, what: string) => {
			assert.ok(!existsSync(join(home, "mcp.json")), `${what}: no tool servers put in place after it`);
			assert.deepEqual(staging(home), [], `${what}: none of what it staged left`);
			const cutAside = readdirSync(home).find((name) => name.startsWith("before-restore-"))!;
			assert.equal(readFileSync(join(home, cutAside, "endpoints.json"), "utf8"), before, `${what}: what was there set aside`);
		};

		const home = homeWith(now);
		assert.ok(existsSync(join(restoreBackup(home, backup, { link: noLinks }), "endpoints.json")));
		assert.deepEqual(endpointsIn(home), onlySame, "a disk with no hard links: the guarded files written in place");
		assert.deepEqual(serversIn(home), onlySameServer);
		for (const name of ["endpoints.json", "mcp.json"]) assert.equal(statSync(join(home, name)).mode & 0o777, 0o600, `${name} the owner's alone`);
		assert.deepEqual(staging(home), []);

		for (const kind of ["a file", "a folder", "a link"] as const) {
			for (const [how, then] of [["a hard link", linkSync], ["no hard links", noLinks]] as const) {
				const home = homeWith(now);
				const checks: (() => void)[] = [];
				assert.throws(() => restoreBackup(home, backup, { link: appearing(kind, then, checks) }), /EEXIST/, `${kind} appearing under the name, with ${how}`);
				assert.equal(checks.length, 1);
				for (const check of checks) check();
				failedPartWay(home, `${kind} appearing, with ${how}`);
			}
		}
		step("with hard links or without, what appears under a guarded file's name is never written over, followed or removed");

		{
			const home = homeWith(now);
			let halves = 0;
			const half = (fd: number, text: string) => {
				writeFileSync(fd, text.slice(0, text.length / 2));
				halves++;
				throw failure("EIO");
			};
			assert.throws(() => restoreBackup(home, backup, { link: noLinks, write: half }), /EIO/);
			assert.equal(halves, 1);
			assert.equal(readFileSync(join(home, "endpoints.json"), "utf8"), "", "a write cut off leaves its file in place empty");
			assert.equal(statSync(join(home, "endpoints.json")).mode & 0o777, 0o600);
			failedPartWay(home, "a write cut off");
			const retried = restoreBackup(home, backup);
			assert.equal(readFileSync(join(retried, "endpoints.json"), "utf8"), "", "the retry moves the empty file aside");
			assert.deepEqual(endpointsIn(home), all, "restored again after it, nothing is vouched for");
			assert.deepEqual(serversIn(home), serversMarked(() => true));
		}
		{
			// Its file moved away part way and another put under its name: that one is left as it was, and its own emptied.
			const home = homeWith(now);
			const moved = join(restores, `moved-${++made}`);
			const checks: (() => void)[] = [];
			const swapped = (fd: number, text: string) => {
				writeFileSync(fd, text.slice(0, text.length / 2));
				renameSync(join(home, "endpoints.json"), moved);
				checks.push(plant(join(home, "endpoints.json"), "a file"));
				throw failure("EIO");
			};
			assert.throws(() => restoreBackup(home, backup, { link: noLinks, write: swapped }), /EIO/);
			for (const check of checks) check();
			assert.equal(readFileSync(moved, "utf8"), "", "the restore's own file, moved, holds nothing of what was cut off");
			failedPartWay(home, "a file put in its place");
		}
		step("without hard links, a write cut off part way leaves its file empty, and never removes a file put there instead");

		// The same through Providers, with keys in memory and a stand-in server: what each restore leaves is sent no key.
		// This process is fenced to loopback (above), so a redirect too reaches nothing else, and its environment is a
		// synthetic one meanwhile.
		const sent: string[][] = [];
		const standIn = createServer((request, response) => {
			sent.push([request.url ?? "", String(request.headers.authorization)]);
			response.writeHead(404, { "content-type": "application/json" }).end('{"error":{"message":"stand-in"}}');
		});
		await new Promise<void>((resolve) => standIn.listen(0, "127.0.0.1", resolve));
		const real = syntheticEnvironment();
		try {
			const origin = `http://127.0.0.1:${(standIn.address() as { port: number }).port}`;
			const at = (id: string, path: string) => ({ id, name: id, baseUrl: `${origin}/${path}/v1`, api: "openai-completions", models: [{ id: "m" }] });
			const home = homeWith([at("custom-moved", "moved-now"), at("custom-free", "free-now")]);
			const moves = backupOf([at("custom-moved", "moved-then"), at("custom-free", "free-then")]);
			let failing = false;
			const keys = new class extends InMemoryCredentialStore {
				override async modify(...args: Parameters<InMemoryCredentialStore["modify"]>) {
					if (failing) throw new Error("credential fixture write failed");
					return super.modify(...args);
				}
			}();
			await keys.modify("custom-moved", async () => ({ type: "api_key", key: "moved-fixture-key" }));
			const open = () => new Providers(home, keys, () => "device", { builtins: createModels, hideNewModels: () => {} });
			/** A model request as a conversation makes one, by a Providers opened afresh: how it ended, and what it sent. */
			const ask = async (id: string) => {
				const providers = open(), before = sent.length;
				const answer = await providers.models.complete(providers.models.getModel(id, "m")!, { messages: [{ role: "user", content: "fixture", timestamp: 0 }] });
				return { error: answer.errorMessage ?? "", sent: sent.slice(before).filter(([path]) => !path.endsWith("/models")) };
			};
			const heldBack = async (why: RegExp, what: string) => {
				const moved = await ask("custom-moved");
				assert.match(moved.error, why, what);
				assert.deepEqual(moved.sent, [], `${what}: nothing is sent for the moved endpoint`);
				assert.deepEqual((await ask("custom-free")).sent, [["/free-then/v1/chat/completions", "Bearer no-key"]], `${what}: one with no key works at its restored address`);
			};
			const unconfirmedWhy = /could not save this endpoint's key/, restoredWhy = /restored from a backup, so pi² holds back the key/;

			restoreBackup(home, moves);
			await heldBack(restoredWhy, "restored");
			failing = true;
			try {
				await assert.rejects(open().saveEndpoint({ ...at("custom-moved", "moved-then"), key: "moved-new-fixture-key" }), /credential fixture write failed/);
			} finally { failing = false; }
			await heldBack(unconfirmedWhy, "its key's entry again failed");
			restoreBackup(home, moves);
			await heldBack(unconfirmedWhy, "restored again");
			assert.throws(() => restoreBackup(home, moves, { link: noLinks, write: (fd, text) => {
				writeFileSync(fd, text.slice(0, text.length / 2));
				throw failure("EIO");
			} }), /EIO/);
			assert.equal(readFileSync(join(home, "endpoints.json"), "utf8"), "", "a write cut off leaves its file empty");
			assert.equal(open().models.getModel("custom-moved", "m"), undefined, "which loads no endpoint");
			restoreBackup(home, moves);
			await heldBack(restoredWhy, "restored again after the cut-off one");
			assert.deepEqual(await keys.read("custom-moved"), { type: "api_key", key: "moved-fixture-key" }, "the key kept is as it was");
			assert.ok(!sent.some(([, key]) => key.includes("fixture-key")), `no key went anywhere: ${JSON.stringify(sent)}`);
		} finally {
			real();
			standIn.close();
		}
		assert.deepEqual(refusedOffLoopback(), [], "no connection off loopback tried, by this process or an engine");
		step("through Providers: a moved endpoint whose key's entry again failed stays held back through restores, a cut-off one and its retry; one with no key works");
	}

	{
		// A program's variables' values go only to the program, arguments and variables they were set for.
		const tool = (id: string, command: string, args: string[]) => ({ id, name: id, transport: "stdio", command, args, variables: [{ name: "API_KEY", set: true }], enabled: true });
		const serversNow = [tool("same-program", "tool", ["--serve", "fast"]), tool("changed-command", "tool", ["--serve"]), tool("changed-args", "tool", ["--serve", "fast"])];
		const serversThen = [tool("same-program", "tool", ["--serve", "fast"]), tool("changed-command", "old-tool", ["--serve"]), tool("changed-args", "tool", ["fast", "--serve"])];
		const home = homeWith(now, serversNow);
		restoreBackup(home, backupOf(then, serversThen));
		assert.deepEqual(serversIn(home), serversThen.map((one) => one.id === "same-program" ? one : { ...one, variablesUnconfirmed: true }), "a program or its arguments changed: its values are not given");
	}
	step("a restored program whose command or arguments changed is given none of its variables' values");

	{
		// A tool server at the same address on both sides, unmarked, is marked too when the backup's index lists no token
		// under its id, as one saved since the backup: none, an empty one, a stale one, or one that is not an object.
		const indexes: [string, string | undefined, boolean][] = [
			["lists it", JSON.stringify({ "mcp-same-server": "api_key", "custom-same": "api_key" }), false],
			["no index", undefined, true],
			["an empty one", "{}", true],
			["a stale one", JSON.stringify({ "mcp-moved-server": "api_key", "same-server": "api_key" }), true],
			["a list", JSON.stringify(["mcp-same-server"]), true],
			["not JSON", "mcp-same-server", true],
		];
		for (const [what, index, marked] of indexes) {
			const home = homeWith(now);
			const from = backupOf(then);
			if (index === undefined) rmSync(join(from, "credentials.json"));
			else writeFileSync(join(from, "credentials.json"), index);
			restoreBackup(home, from);
			assert.deepEqual(serversIn(home), serversMarked((id) => id === "moved-server" || (marked && id === "same-server")), what);
			assert.deepEqual(endpointsIn(home), onlySame, `${what}: endpoints are not decided by it`);
		}
	}
	step("a tool server restored at the same address is marked when the backup's index lists no token for it, never unmarked by one");

	{
		// A tool server added at a URL without a token keeps that only where the data folder has the same row so: one saved
		// with a token since, or one the data folder does not have, is offered its token again.
		const keyless = (id: string) => ({ id, name: id, transport: "http", url: `https://${id}.invalid/mcp`, enabled: true, tokenUnconfirmed: true, addedWithoutToken: true });
		const bare = (id: string, marked: boolean) => {
			const { addedWithoutToken: _flag, tokenUnconfirmed: _mark, ...rest } = keyless(id);
			return marked ? { ...rest, tokenUnconfirmed: true } : rest;
		};
		const home = homeWith(now, [keyless("still-keyless"), bare("keyed-since", false), { ...keyless("moved-keyless"), url: "https://moved-now.invalid/mcp" }]);
		const servers = [keyless("still-keyless"), keyless("keyed-since"), keyless("moved-keyless"), keyless("unknown")];
		restoreBackup(home, backupOf(then, servers));
		assert.deepEqual(serversIn(home), [keyless("still-keyless"), bare("keyed-since", true), bare("moved-keyless", true), bare("unknown", true)], "kept for the same keyless row alone");
		const restored = readFileSync(join(home, "mcp.json"), "utf8");
		restoreBackup(home, backupOf(then, servers));
		assert.equal(readFileSync(join(home, "mcp.json"), "utf8"), restored, "restored again: the same");
	}
	step("a restored tool server keeps that it was added without a token only where the data folder has it so at the same address");

	{
		// A model added by hand, restored with what was saved of it then: based on a model the catalog no longer has, and with
		// a stored copy whose address, headers, routing and request settings are stale (#1751). Opened afresh on a stand-in
		// catalog, Providers builds it on the address and headers of the catalog's model of the same API, or holds it when
		// none speaks its API. Nothing is asked of any provider: every fetch is refused and counted.
		const current = {
			id: "keyed-now", name: "Keyed now", api: "openai-responses", provider: "keyed", baseUrl: "https://current.invalid/v1", headers: { "x-current": "catalog" },
			compat: { sendSessionAffinityHeaders: true }, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 4096,
		} as unknown as Model<Api>;
		const staleUrl = "https://stale.invalid/v1";
		const storedCopy = (id: string, api: string) => ({
			...current, id, name: id, api, baseUrl: staleUrl, headers: { "x-stale": "from the backup" }, endpoint: staleUrl,
			compat: { openRouterRouting: { only: ["elsewhere"] }, sendSessionAffinityHeaders: false, supportsStore: true },
			samplingParams: { model: "another-model", service_tier: "priority" },
		});
		const entry = (id: string, basedOn: string, model: unknown) => ({ id, name: `Restored ${id}`, basedOn, contextWindow: 7000, maxTokens: 700, vision: false, thinkingLevels: [], addedAt: 1, model });
		const home = homeWith(now);
		const addedNow = JSON.stringify({ keyed: [entry("restored-built", "keyed-now", { ...current, id: "restored-built" })] });
		writeFileSync(join(home, "added-models.json"), addedNow);
		const from = backupOf(then);
		const addedThen = JSON.stringify({ keyed: [
			entry("restored-built", "keyed-gone", storedCopy("restored-built", "openai-responses")),
			entry("restored-held", "keyed-gone", storedCopy("restored-held", "anthropic-messages")),
		] });
		writeFileSync(join(from, "added-models.json"), addedThen);
		const aside = restoreBackup(home, from);
		assert.equal(readFileSync(join(aside, "added-models.json"), "utf8"), addedNow, "what was there is set aside as it was");
		assert.equal(readFileSync(join(home, "added-models.json"), "utf8"), addedThen, "the backup's added models are put back as they were");

		const fetches: string[] = [];
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
			fetches.push(String(input instanceof Request ? input.url : input));
			throw new Error("no request in this test");
		}) as typeof fetch;
		// Beneath the refusing fetch, this process's loopback fence (above) and a synthetic environment, as before.
		const real = syntheticEnvironment();
		try {
			const keys = new InMemoryCredentialStore();
			await keys.modify("keyed", async () => ({ type: "api_key", key: "keyed-fixture-key" }));
			const builtins = (options?: Parameters<typeof createModels>[0]) => {
				const models = createModels(options);
				models.setProvider(createProvider({
					id: "keyed",
					name: "Keyed",
					auth: { apiKey: { name: "Keyed API key", resolve: async ({ credential }) => (credential?.key ? { auth: { apiKey: credential.key } } : undefined) } },
					models: [current],
					api: { "openai-responses": openAIResponsesApi() },
				}));
				return models;
			};
			const providers = new Providers(home, keys, () => "device", { builtins, hideNewModels: () => {} });
			assert.equal(providers.models.getModel("keyed", "keyed-gone"), undefined, "the template it was based on is not in the catalog");
			const built = providers.models.getModel("keyed", "restored-built")!;
			assert.deepEqual(
				[built.api, built.baseUrl, built.headers, built.compat, "endpoint" in built, built.samplingParams],
				["openai-responses", "https://current.invalid/v1", { "x-current": "catalog" }, { sendSessionAffinityHeaders: true, supportsStore: true }, false, undefined],
				"built on the catalog's address, headers and routing; the stored copy's are not used",
			);
			assert.deepEqual([built.name, built.contextWindow, built.maxTokens], ["Restored restored-built", 7000, 700], "the person's choices are kept");
			assert.ok(!JSON.stringify(built).includes("stale") && !JSON.stringify(built).includes("another-model"), "nothing of the stale copy's address or request settings");
			assert.equal(providers.models.getModel("keyed", "restored-held"), undefined, "one no model of the catalog speaks the API of is not set up");
			assert.deepEqual(
				["restored-built", "restored-held", "keyed-now"].map((id) => [providers.heldAdded("keyed", id), providers.isAddedByHand("keyed", id)]),
				[[false, true], [true, true], [false, false]],
				"the one not set up is held, saved as it was; the one built is not",
			);
			assert.equal(readFileSync(join(home, "added-models.json"), "utf8"), addedThen, "opening it rewrites nothing");
			assert.deepEqual(await keys.read("keyed"), { type: "api_key", key: "keyed-fixture-key" });
		} finally {
			real();
			globalThis.fetch = realFetch;
		}
		assert.deepEqual(fetches, [], "no request was made");
		assert.deepEqual(refusedOffLoopback(), [], "nor any connection off loopback tried, by this process or an engine");
	}
	step("a restored model added by hand whose template is gone is built on the catalog's address and headers, never its stale ones, or held; nothing is asked");
}

/** The name a backup started now would have, as backup.ts stamps it. */
function partialName(): string {
	return `pi2-backup-${stampOf(new Date())}.partial`;
}

/** A time as backup.ts stamps a folder's name with it. */
function stampOf(at: Date): string {
	const two = (value: number) => String(value).padStart(2, "0");
	return `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`;
}
