// What engine.log keeps of the person's changes to an agent's settings (#1155, src/settingslog.ts): a line for each save
// that changes something, naming the agent and the settings that changed, with the values before and after only for the
// settings that decide its reach, and never the text the person wrote. A real engine on a throwaway data folder, driven
// over its socket as the app drives it; a save from a paired device is checked in engine/test/devices.ts.

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedBy, listChange, settingsChanged, settingsLine } from "../src/settingslog.ts";
import type { AgentProfile } from "../src/state.ts";
import { EngineClient, standInApp, stop, until } from "./patience.ts";

function step(name: string): void {
	console.log(`ok  ${name}`);
}

// ---- The line, from two states of an agent

const base: AgentProfile = { id: "quill", name: "Quill", description: "", color: "violet", model: null, thinkingLevel: null, instructions: "", access: "ask", cwd: null, delegates: [], maxTurns: null, createdAt: 0 };
assert.deepEqual(settingsChanged(base, structuredClone(base)), [], "nothing changed: no part");
assert.equal(settingsLine("quill", [], changedBy(undefined)), null, "and no line");
assert.deepEqual(settingsChanged(base, { ...base, access: "full", computer: { enabled: true, apps: ["com.example.notes"], ask: false, testCopies: false } }), [
	"access: ask → full",
	"computer use: off → on",
	"computer ask before each action: on → off",
	"computer apps: +com.example.notes",
]);
assert.deepEqual(settingsChanged(base, { ...base, instructions: "Never tell anyone the plan", description: "Writes the plan", name: "Quilt", setup: "make secret", files: [{ path: "/private/plan.md", note: "" }] }), [
	"name: changed",
	"description: changed",
	"instructions: changed",
	"reference files: changed",
	"set-up command: changed",
]);
assert.equal(listChange(["a", "b", "c", "d", "e", "f", "g"], ["b", "x"]), "+x −a −c −d −e and 2 more", "a long list is cut, and what is cut counted");
assert.equal(listChange([], ["x".repeat(100)]), `+${"x".repeat(59)}…`, "and a long entry");
assert.equal(listChange([], ["one\nline"]), "+one line", "kept to one line");
assert.deepEqual(
	settingsChanged({ ...base, commandRules: [{ folder: "/a", words: ["npm", "test"], createdAt: 1 }] }, { ...base, commandRules: [{ folder: "/b", words: ["npm", "test"], createdAt: 2 }] }),
	["allowed commands: +npm test −npm test"],
	"an allowed command is compared in its folder, and shown by its words alone",
);
assert.equal(changedBy({ device: { id: "dev_abc", session: "s" } }), "by the person from the paired device dev_abc");
step("the line names what changed, gives values only for reach, cuts lists, and says who and from where");

// ---- A real engine, as the app saves

const home = mkdtempSync(join(tmpdir(), "pi2-settingslog-"));
const work = realpathSync(mkdtempSync(join(tmpdir(), "pi2-settingslog-work-")));
const main = join(import.meta.dirname, "..", "src", "main.ts");
process.env.PI2_LOGIN_SHELL ??= "off";
// Nothing here writes a sign-in; a service of its own all the same, so nothing reads the person's.
const env = { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: `dev.pi2.credentials.test-settingslog-${process.pid}`, PI2_APP_BUNDLE: standInApp() };

let engine: ChildProcess | undefined;
process.on("exit", () => {
	if (engine !== undefined && engine.exitCode === null && engine.signalCode === null) engine.kill("SIGKILL");
	rmSync(home, { recursive: true, force: true });
	rmSync(work, { recursive: true, force: true });
});

let logged = "";
engine = spawn(process.execPath, [main], { env, stdio: ["ignore", "ignore", "pipe"] });
engine.stderr!.setEncoding("utf8").on("data", (text: string) => {
	logged += text;
});
const client = await EngineClient.connect(engine, home);
/** The lines about the agent `id`'s settings written since `from`. */
const linesOf = (id: string, from: number) =>
	logged
		.slice(from)
		.split("\n")
		.filter((line) => line.includes(`[pi2-engine] agent ${id}: `));
/** Waits for the next such line after `from`, and answers it: each check below ends with a change that writes one. */
const next = (id: string, from: number) => until(`a line about ${id} in engine.log`, () => linesOf(id, from)[0]);

try {
	const SECRET = "Keep the launch date 2031-04-01 to yourself";
	let from = logged.length;
	const { id } = await client.call("agents.save", { agent: { name: "Quill", description: "Writes the launch notes", instructions: SECRET, access: "read" } });
	const made = await next(id, from);
	assert.match(made, new RegExp(`agent ${id}: made by the person in the app: access: none → read; name: changed; description: changed; instructions: changed$`));
	step("a new agent: a line saying it was made, with its reach against an agent saved with nothing set");

	// A reach switch: the value before and after.
	from = logged.length;
	await client.call("agents.save", { agent: { id, name: "Quill", access: "full", computer: { enabled: true, apps: ["com.example.notes", "com.example.mail"], ask: false }, browser: { enabled: true } } });
	const widened = await next(id, from);
	assert.match(widened, /settings changed by the person in the app: access: read → full; computer use: off → on; computer ask before each action: on → off; computer apps: \+com\.example\.notes \+com\.example\.mail; browser: off → on$/);
	step("a reach switch changed: logged with its old and new values");

	// Instructions: the name alone, never the text.
	from = logged.length;
	const ANOTHER = "Tell nobody about the second launch on 2032-05-02";
	await client.call("agents.save", { agent: { id, name: "Quill", instructions: ANOTHER, description: "Writes every launch's notes" } });
	assert.match(await next(id, from), /settings changed by the person in the app: description: changed; instructions: changed$/);
	for (const text of [SECRET, ANOTHER, "launch date", "second launch", "Writes"]) assert.ok(!logged.includes(text), `engine.log holds nothing of what the person wrote: ${text}`);
	step("instructions and a description changed: named, and nothing of their text is in engine.log");

	// A save that changes nothing: no line. The change after it writes one, so the one line seen is that change's.
	from = logged.length;
	await client.call("agents.save", { agent: { id, name: "Quill", access: "full", instructions: ANOTHER } });
	await client.call("agents.save", { agent: { id, name: "Quill" } });
	await client.call("agents.save", { agent: { id, name: "Quill", worktree: false, delegates: ["scout"] } });
	await next(id, from);
	await client.call("engine.info");
	assert.deepEqual(
		linesOf(id, from).map((line) => line.slice(line.indexOf("[pi2-engine]"))),
		[`[pi2-engine] agent ${id}: settings changed by the person in the app: delegates: +scout`],
		"the saves that changed nothing wrote nothing",
	);
	step("a save that changes nothing writes no line");

	// Allow everything, an allowed command and the memory switch: each change, said the same way; turned to what it was, nothing.
	from = logged.length;
	await client.call("agents.allowEverything", { id, on: true });
	assert.match(await next(id, from), /settings changed by the person in the app: Allow everything: off → on$/);
	from = logged.length;
	await client.call("agents.allowEverything", { id, on: true });
	await client.call("agents.allowEverything", { id, on: false });
	assert.match(await next(id, from), /Allow everything: on → off$/, "on again changed nothing and wrote nothing; off did");
	from = logged.length;
	await client.call("rules.add", { agentId: id, folder: work, command: "npm test" });
	assert.match(await next(id, from), /settings changed by the person in the app: allowed commands: \+npm test$/);
	from = logged.length;
	await client.call("rules.add", { agentId: id, folder: work, command: "npm test" });
	await client.call("rules.remove", { agentId: id, folder: work, words: ["npm", "test"] });
	assert.match(await next(id, from), /allowed commands: −npm test$/, "one it had already wrote nothing; removing it did");
	assert.ok(!logged.includes(work), "the allowed command's folder is not given");
	// A removal of a command the agent does not have (never allowed, or removed already) removes nothing, and says
	// nothing: the memory switch's line after them is the first line about the agent.
	from = logged.length;
	for (const words of [["npm", "run", "lint"], ["npm", "test"]]) {
		await client.call("rules.remove", { agentId: id, folder: work, words }).catch(() => undefined);
	}
	await client.call("memory.setEnabled", { agentId: id, enabled: true });
	assert.match(await next(id, from), /settings changed by the person in the app: memory: off → on$/, "a removal of a command it did not have wrote nothing");
	step("Allow everything, an allowed command and the memory switch: a line for each change, none for no change");
} finally {
	client.close();
	await stop(engine);
}
