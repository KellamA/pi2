// Who may answer for the person, where it is decided (#1091): src/mayanswer.ts, an owner's path, which main.ts only
// calls. This test is one too. It checks, in this order:
//
// - that main.ts decides nothing of it itself: it imports nothing of answers.ts, never names the check's parts, and no
//   other file can mark a connection as the test copy's;
// - without an engine: no request is handed to a handler before the table was checked, a table with a request in no
//   list is never served, a device's session is never the app's, and the test copy's key, as a copy laid out as
//   scripts/test-copy lays one out has it;
// - with a real engine that knows no app, so that no connection is the app's: every request of answers.ts's two lists
//   of the person's (`PERSON_REQUESTS`), sent with parameters that make it the person's, is refused with `personOnly`'s
//   words before any handler runs. The sweep reads the lists themselves, so a request added to them later is swept
//   too, and any way main.ts found to hand one to its handler without mayanswer.ts's check fails here. That every
//   request the engine registers is in exactly one class, so that none can be left out, is checked as the engine
//   starts (`serveHandlers`), and the last part shows an engine with one left out does not listen.

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ONLY_FROM_THE_HELPER, PERSON_REQUESTS, personOnly } from "../src/answers.ts";
import type { Client } from "../src/clients.ts";
import { EngineClient, stop } from "./patience.ts";

process.env.PI2_LOGIN_SHELL ??= "off";
// The bundle that judges a connection is worked out as mayanswer.ts loads: this test's has none, as an engine started
// without the app has none, so that no connection is the app's.
delete process.env.PI2_APP_BUNDLE;
delete process.env.PI2_TEST_COPY;
const { mayAnswer, NOT_SERVED, openDeviceSessions, serveHandlers, takeRequest, testCopyAnswerer } = await import("../src/mayanswer.ts");

const work = realpathSync(mkdtempSync(join(tmpdir(), "pi2-mayanswer-")));
const src = join(import.meta.dirname, "..", "src");
const main = join(src, "main.ts");
const engines: ChildProcess[] = [];
process.on("exit", () => {
	for (const child of engines) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	rmSync(work, { recursive: true, force: true });
});

function step(text: string): void {
	console.log(`ok  ${text}`);
}

/** A client as main.ts makes one for a connection, on a stand-in wire that keeps what it is sent. */
function standIn(device?: Client["device"]): { client: Client; sent: any[] } {
	const sent: any[] = [];
	const socket = { write: (line: string) => sent.push(JSON.parse(line)), destroyed: false, destroy: () => {} };
	return { client: { socket, subscriptions: new Map(), shown: new Set(), ...(device === undefined ? {} : { device }) }, sent };
}

// ---- main.ts decides nothing of it itself

{
	const source = readFileSync(main, "utf8");
	assert.doesNotMatch(source, /from "\.\/answers\.ts"/, "main.ts imports nothing of answers.ts: its lists are applied in mayanswer.ts");
	for (const name of ["personOnly", "answersForThePerson", "settingsForThePerson", "AppCheck", "appBundle", "checkRequestClasses", "checkDeviceLists", "forTheHelper", "wireRemote", "testCopy", "timingSafeEqual"]) {
		assert.doesNotMatch(source, new RegExp(`\\b${name}\\b`), `main.ts does not name ${name}: that is mayanswer.ts's`);
	}
	for (const name of ["takeRequest", "serveHandlers", "openDeviceSessions", "testCopyAnswerer"]) assert.match(source, new RegExp(`\\b${name}\\(`), `main.ts calls ${name}`);
	assert.doesNotMatch(readFileSync(join(src, "clients.ts"), "utf8"), /\btestCopy\b/, "a client has no flag another file could set to make it the test copy's");
	step("main.ts only calls mayanswer.ts: it imports nothing of answers.ts and names none of the check's parts");
}

// ---- Without an engine

{
	const { client, sent } = standIn();
	takeRequest(client, { id: 1, method: "engine.info" });
	takeRequest(client, { id: 2, method: "inbox.decide", params: { id: "x", decision: "once" } });
	assert.deepEqual(sent, [{ id: 1, error: NOT_SERVED }, { id: 2, error: NOT_SERVED }]);
	assert.throws(() => openDeviceSessions({ inbox: undefined as never, greet: () => {}, drop: () => {} }), /not checked/);
	// A table holding a request in no list: refused, and so never served.
	let handled = false;
	assert.throws(() => serveHandlers({ log: () => {}, handlers: { "mayanswer.unplaced": async () => (handled = true) } }), /mayanswer\.unplaced belongs to 0 device lists/);
	takeRequest(client, { id: 3, method: "mayanswer.unplaced" });
	assert.deepEqual(sent.at(-1), { id: 3, error: NOT_SERVED });
	assert.equal(handled, false);
	step("no request reaches a handler before the table is checked, and a table with a request in no list is never served");
}

const DEVICE = { id: "device-1", session: "session-1" };
{
	assert.deepEqual(await mayAnswer(standIn(DEVICE).client), { allowed: false, why: "this is a paired device's session, which is never the app" });
	assert.deepEqual(await mayAnswer(standIn().client), { allowed: false, why: "this engine does not know which app it belongs to" });
	assert.equal(testCopyAnswerer(() => assert.fail("nothing to say")), undefined, "an engine that is no test copy's has no answerer");
	step("a device's session is never the app's, nor any connection of an engine that knows no app; and no answerer outside a test copy");
}

// ---- The test copy's key, in a copy laid out as scripts/test-copy lays one out, which testCopySuffix checks: its data
// folder under a home of this test's own, its Keychain service named (nothing is written there), and its bundle in this
// checkout's app/build/test-copies (git ignores it), removed at the end.

{
	const suffix = `test-mayanswer-${process.pid}`;
	const userHome = mkdtempSync(join(work, "user-"));
	const data = join(userHome, "Library", "Application Support", `pi2-${suffix}`);
	mkdirSync(data, { recursive: true });
	const copies = join(import.meta.dirname, "..", "..", "app", "build", "test-copies");
	const copyFolder = join(copies, suffix);
	const elsewhere = join(work, "copy-elsewhere");
	process.on("exit", () => rmSync(copyFolder, { recursive: true, force: true }));
	const layOut = (folder: string) => {
		mkdirSync(join(folder, `pi² ${suffix}.app`, "Contents", "MacOS"), { recursive: true });
		writeFileSync(join(folder, `pi² ${suffix}.app`, "Contents", "MacOS", "pi2"), "");
	};
	layOut(copyFolder);
	const before = { HOME: process.env.HOME, PI2_HOME: process.env.PI2_HOME, PI2_KEYCHAIN_SERVICE: process.env.PI2_KEYCHAIN_SERVICE, PI2_TEST_COPY: process.env.PI2_TEST_COPY };
	Object.assign(process.env, { HOME: userHome, PI2_HOME: data, PI2_KEYCHAIN_SERVICE: `dev.pi2.credentials.${suffix}`, PI2_TEST_COPY: suffix });
	try {
		const said: unknown[][] = [];
		const answerer = testCopyAnswerer((...parts) => said.push(parts));
		assert.ok(answerer !== undefined, `a test copy's engine has the answerer: ${JSON.stringify(said)}`);
		const keyFile = join(copyFolder, "answer-key");
		assert.equal(statSync(keyFile).mode & 0o777, 0o600, "its key is readable by the person alone");
		const key = readFileSync(keyFile, "utf8").trim();
		assert.match(key, /^[0-9a-f]{64}$/);
		assert.ok(!existsSync(join(copyFolder, `.answer-key-${process.pid}`)), "and left nothing half written");

		const { client } = standIn();
		const wrong = key.slice(0, -1) + (key.endsWith("0") ? "1" : "0");
		for (const params of [{}, { key: "" }, { key: key.slice(1) }, { key: wrong }, { key: `${key}0` }, { key: [key] }]) {
			await assert.rejects(answerer(params, client), /That is not this test copy's key/, JSON.stringify(params));
		}
		assert.deepEqual(await mayAnswer(client), { allowed: false, why: "this engine does not know which app it belongs to" }, "a wrong key changes nothing");
		assert.deepEqual(await answerer({ key }, client), {});
		assert.deepEqual(await mayAnswer(client), { allowed: true, why: "this connection gave the test copy's key" });
		assert.equal((await mayAnswer(standIn().client)).allowed, false, "another connection is still not the app's");
		const device = standIn(DEVICE).client;
		assert.deepEqual(await answerer({ key }, device), {});
		assert.deepEqual(await mayAnswer(device), { allowed: false, why: "this is a paired device's session, which is never the app" }, "a device's session is never the app's, with the key too");

		// The copy's folder in the checkout a link to one elsewhere: no key is written through it.
		rmSync(copyFolder, { recursive: true, force: true });
		layOut(elsewhere);
		symlinkSync(elsewhere, copyFolder);
		assert.equal(testCopyAnswerer((...parts) => said.push(parts)), undefined);
		assert.match(String(said.at(-1)), /^test-copy cannot answer for the person in this copy:,.* is not a folder$/);
		assert.ok(!existsSync(join(elsewhere, "answer-key")), "and wrote no key there");
	} finally {
		for (const [name, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(copyFolder, { recursive: true, force: true });
	}
	step("a test copy's key: written for the person alone, a wrong one refused, the right one making that connection alone the person's, never a device's, and never through a link");
}

// ---- A real engine that knows no app: every request of the person's is refused, from its handler's door

/** Parameters that make `method` the person's (`personOnly`), among a few: a new conditional entry may need one more. */
const CANDIDATES: Record<string, unknown>[] = [{}, { confirmLimit: "a-reading" }, { on: true }, { model: { provider: "demo", modelId: "demo-1" } }];
/** The requests only a test copy's engine has (answers.ts, `ONLY_IN_TEST_COPIES`): this engine is none. */
const ONLY_IN_TEST_COPIES = ["test-copy.fillProject"];

{
	const home = mkdtempSync(join(work, "home-"));
	const env: NodeJS.ProcessEnv = { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: `dev.pi2.credentials.test-mayanswer-${process.pid}` };
	const engine = spawn(process.execPath, [main], { env, stdio: ["ignore", "ignore", "inherit"] });
	engines.push(engine);
	const client = await EngineClient.connect(engine, home);
	try {
		assert.deepEqual(await client.call("connection.mayAnswer"), { mayAnswer: false, why: "this engine does not know which app it belongs to" });

		const swept: string[] = [];
		const unknown: string[] = [];
		const sweep = [...new Set(PERSON_REQUESTS)].map((method) => {
			const params = CANDIDATES.find((candidate) => personOnly(method, candidate) !== undefined);
			assert.ok(params !== undefined, `${method} is the person's with none of the parameters this test tries: add one to CANDIDATES`);
			return [method, params] as const;
		});
		// The two that are the person's by their parameters alone.
		sweep.push(["chat.continueWithAgent", { id: 1, cwd: "/" }], ["work.act", { action: "assign", confirmLimit: "a-reading" }]);
		for (const [method, params] of sweep) {
			const reason = personOnly(method, params)!;
			const error = await client.call(method, params).then(
				(result) => assert.fail(`${method} ${JSON.stringify(params)} reached its handler from a connection that is not the app's: ${JSON.stringify(result)}`),
				(error: Error) => error.message,
			);
			if (error === `Unknown method: ${method}`) unknown.push(method);
			else {
				assert.equal(error, reason, `${method} ${JSON.stringify(params)} is refused with personOnly's words, before its handler`);
				swept.push(method);
			}
		}
		assert.deepEqual(unknown, ONLY_IN_TEST_COPIES, "every request of the person's but a test copy's is one this engine has");
		assert.ok(swept.length > 100, `the sweep reached the lists (${swept.length})`);

		// The socket's other refusals, and an open request, as before the move.
		await assert.rejects(client.call("remote.attach", {}), (error: Error) => error.message === ONLY_FROM_THE_HELPER);
		await assert.rejects(client.call("not-a-request"), /^Error: Unknown method: not-a-request$/);
		await assert.rejects(client.call("test-copy.answerer", { key: "" }), /^Error: Unknown method: test-copy\.answerer$/);
		assert.equal((await client.call("engine.info")).pid, engine.pid, "an open request reaches its handler");
		step(`an engine that knows no app refuses each of the ${swept.length} requests of the person's, with personOnly's words, before its handler`);
	} finally {
		client.close();
		await stop(engine);
	}
}

// ---- An engine with a request in no list does not listen: the check is made before the socket opens

{
	const home = mkdtempSync(join(work, "unplaced-"));
	let errors = "";
	const engine = spawn(process.execPath, [main], { env: { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: `dev.pi2.credentials.test-mayanswer-${process.pid}`, PI2_UNPLACED_HANDLER: "mayanswer.unplaced" }, stdio: ["ignore", "ignore", "pipe"] });
	engines.push(engine);
	engine.stderr!.setEncoding("utf8").on("data", (text: string) => (errors += text));
	const code = await new Promise<number | null>((resolve) => engine.once("exit", resolve));
	assert.notEqual(code, 0, "the engine did not start");
	assert.match(errors, /mayanswer\.unplaced belongs to 0 device lists \(expected one\)/);
	assert.ok(!existsSync(join(home, "engine.sock")), "and never listened");
	step("an engine with a request in no list stops before it opens its socket");
}
