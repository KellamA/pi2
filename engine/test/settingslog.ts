// What engine.log keeps of the person's changes to an agent's settings (#1155, src/settingslog.ts): a line for each save
// that changes something, naming the agent and the settings that changed, with the values before and after only for the
// settings that decide its reach, and never the text the person wrote. Also the line the carry-over writes for each
// agent it makes (#1215), which says the carry-over made it, and the line a project's new orchestrator has (#1224). A
// real engine on a throwaway data folder, driven over its socket as the app drives it; a save from a paired device is
// checked in engine/test/devices.ts.

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedBy, listChange, settingsChanged, settingsLine } from "../src/settingslog.ts";
import type { AgentProfile } from "../src/state.ts";
import { EngineClient, standInApp, stop, testKeychain, until } from "./patience.ts";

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
/** A folder of its own for the second project, since one folder holds one project. */
const other = realpathSync(mkdtempSync(join(tmpdir(), "pi2-settingslog-other-")));
const main = join(import.meta.dirname, "..", "src", "main.ts");
process.env.PI2_LOGIN_SHELL ??= "off";
// The demo model runs the conversations below (a project's orchestrator and an agent under Ask first) quickly enough not to matter.
process.env.PI2_DEMO_TOKENS_PER_SECOND ??= "100000";
// Nothing here writes a sign-in; a service of its own all the same, so nothing reads the person's.
const env = { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: testKeychain(`dev.pi2.credentials.test-settingslog-${process.pid}`), PI2_APP_BUNDLE: standInApp() };

let engine: ChildProcess | undefined;
process.on("exit", () => {
	if (engine !== undefined && engine.exitCode === null && engine.signalCode === null) engine.kill("SIGKILL");
	rmSync(home, { recursive: true, force: true });
	rmSync(work, { recursive: true, force: true });
	rmSync(other, { recursive: true, force: true });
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
/** A line as `linesOf` gives it, from the engine's tag on, to compare whole. */
const bare = (line: string) => line.slice(line.indexOf("[pi2-engine]"));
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

	// ---- The other ways the person makes or changes an agent (#1190): a duplicate, an agent added to a project, Update
	// from template, a removed project agent put back, and an approval answered "rule".

	// An agent as the app is sent it, by its id.
	const stored = (agentId: string) => (client.events.agents?.agents as { id: string; removedAt?: number }[] | undefined)?.find((agent) => agent.id === agentId);
	const TEMPLATE_TEXT = "Check the sources before you write, and never quote this line";
	from = logged.length;
	const template = (await client.call("agents.save", { agent: { name: "Researcher", access: "read", instructions: TEMPLATE_TEXT } })).id as string;
	await next(template, from);

	// A duplicate: a made line, with what it may reach, and nothing of the source's instructions.
	from = logged.length;
	const duplicate = (await client.call("agents.duplicate", { id: template })).id as string;
	assert.equal(bare(await next(duplicate, from)), `[pi2-engine] agent ${duplicate}: made by the person in the app: access: none → read; name: changed; instructions: changed`);
	step("a duplicate: a line saying it was made, with its reach, and none of the instructions' text");

	// A project made with a template: its orchestrator is a copy of it, and has a line saying it was made, with what it
	// may reach and the memory switch among it, and none of its instructions' text (#1224).
	from = logged.length;
	const second = (await client.call("projects.create", { folder: other, template })) as { id: string; conversation: number };
	const orchestratorOf = (projectId: string) =>
		client.until("the project's orchestrator", () => (client.events.projects?.projects as { id: string; orchestratorId: string }[] | undefined)?.find((row) => row.id === projectId)?.orchestratorId);
	const secondOrchestrator = await orchestratorOf(second.id);
	assert.equal(
		bare(await next(secondOrchestrator, from)),
		`[pi2-engine] agent ${secondOrchestrator}: made by the person in the app: access: none → read; name: changed; instructions: changed; folder: changed`,
	);
	for (const text of [TEMPLATE_TEXT, "Check the sources"]) assert.ok(!logged.includes(text), `engine.log holds nothing of what the person wrote: ${text}`);
	step("a project made from a template: a line saying its orchestrator was made, with what it may reach");

	// The project: its orchestrator's conversation is where the person removes an agent through the project's tools. Its
	// orchestrator, a copy of the default one, has a line too, as an agent added to a project or the carry-over's does.
	from = logged.length;
	const { id: projectId, conversation: parent } = (await client.call("projects.create", { folder: work })) as { id: string; conversation: number };
	const orchestrator = await orchestratorOf(projectId);
	assert.equal(
		bare(await next(orchestrator, from)),
		`[pi2-engine] agent ${orchestrator}: made by the person in the app: access: none → ask; built-in tools: +compact on; memory: off → on; name: changed; instructions: changed; early summarizing: changed; folder: changed`,
	);
	step("a project made with no template: a line saying its orchestrator was made, its memory switch among what it may reach");
	await client.call("conversation.open", { id: parent });
	await client.until("the orchestrator's conversation", () => client.conversations.get(parent)?.state);

	// An agent added to the project, from a template and from settings: a made line each.
	from = logged.length;
	const research = (await client.call("projects.addAgent", { projectId, template })).id as string;
	assert.equal(
		bare(await next(research, from)),
		`[pi2-engine] agent ${research}: made by the person in the app: access: none → read; name: changed; instructions: changed; folder: changed`,
	);
	from = logged.length;
	const helper = (await client.call("projects.addAgent", { projectId, agent: { name: "Helper", access: "ask", browser: { enabled: true } } })).id as string;
	assert.equal(bare(await next(helper, from)), `[pi2-engine] agent ${helper}: made by the person in the app: access: none → ask; browser: off → on; name: changed; folder: changed`);
	step("an agent added to a project, from a template or from settings: a line saying it was made");

	// Update from template: the settings it brought, and the memory switch with them, in one line.
	const SECOND_TEXT = "Read the sources twice before writing, and never quote this line";
	await client.call("agents.save", { agent: { id: template, name: "Researcher", access: "full", instructions: SECOND_TEXT } });
	await client.call("memory.setEnabled", { agentId: template, enabled: true });
	from = logged.length;
	assert.equal((await client.call("agents.updateFromTemplate", { id: research, apply: true })).applied, true);
	assert.equal(bare(await next(research, from)), `[pi2-engine] agent ${research}: settings changed by the person in the app: access: read → full; memory: off → on; instructions: changed`);
	// Nothing left to bring: no line at all, the next change's being the first.
	from = logged.length;
	await client.call("agents.updateFromTemplate", { id: research, apply: true });
	await client.call("memory.setEnabled", { agentId: helper, enabled: true });
	await next(helper, from);
	await client.call("engine.info");
	assert.deepEqual(linesOf(research, from).map(bare), [], "an update that brings nothing wrote no line");
	step("Update from template: one line for the settings it brought, the memory switch among them, and none for nothing to change");
	for (const text of [TEMPLATE_TEXT, SECOND_TEXT, "Check the sources", "never quote this line"]) assert.ok(!logged.includes(text), `engine.log holds nothing of what the person wrote: ${text}`);

	// Restore: nothing for an agent that is not removed; a line of its own once it is.
	from = logged.length;
	await client.call("agents.restore", { id: research });
	await client.call("memory.setEnabled", { agentId: helper, enabled: false });
	await next(helper, from);
	await client.call("engine.info");
	assert.deepEqual(linesOf(research, from).map(bare), [], "restoring an agent that is not removed wrote nothing");
	/** Runs a `project_agents` call in the project's conversation, and waits for its run to end. */
	const projectTool = async (args: Record<string, unknown>) => {
		const tools = () => ((client.conversations.get(parent)?.items ?? []) as { kind: string }[]).filter((item) => item.kind === "tool").length;
		const before = tools();
		await client.call("submit", { id: parent, text: `/tool project_agents ${JSON.stringify(args)}` });
		await client.until("the tool's answer", () => {
			const conversation = client.conversations.get(parent);
			return conversation !== undefined && conversation.state.busy === false && tools() > before ? conversation : undefined;
		});
	};
	await projectTool({ action: "remove", agent: "Researcher" });
	await client.until("the agent removed", () => stored(research)?.removedAt !== undefined);
	from = logged.length;
	await client.call("agents.restore", { id: research });
	assert.equal(
		bare(await next(research, from)),
		`[pi2-engine] agent ${research}: restored by the person in the app: access: none → full; name: changed; instructions: changed; folder: changed`,
	);
	step("a removed project agent put back: a line of its own, with what it may reach; none for one not removed");

	// An approval answered "rule" keeps an allowed command for the agent, and says so as `rules.add` does.
	const asker = (await client.call("agents.save", { agent: { name: "Asker", access: "ask" } })).id as string;
	const { id: asking } = await client.call("conversation.create", { agentId: asker });
	await client.call("conversation.open", { id: asking });
	await client.until("the conversation under Ask first", () => client.conversations.get(asking)?.state);
	// The agent it runs as: one the engine carried into a project is a copy, and the rule goes to that one (carryover.ts).
	const askerRuns = await client.until("the conversation's agent", () =>
		(client.events.library?.conversations as { id: number; runsAs?: string }[] | undefined)?.find((row) => row.id === asking)?.runsAs,
	);
	from = logged.length;
	void client.call("submit", { id: asking, text: "/bash echo hello" });
	const approval = await client.until("an approval offering a rule", () =>
		(client.events.inbox?.items as { kind: string; tool?: string; rule?: unknown; id: string }[] | undefined)?.find((item) => item.kind === "approval" && item.tool === "bash" && item.rule !== undefined),
	);
	await client.call("inbox.decide", { id: approval.id, decision: "rule" });
	// The rule the engine offered is the command's first word, as rules.ts keeps it, and the line says only that it was
	// answered in an approval: the hook that keeps it does not know whether the app or a paired device answered.
	assert.equal(bare(await next(askerRuns, from)), `[pi2-engine] agent ${askerRuns}: settings changed by the person, answering an approval: allowed commands: +echo`);
	await client.until("the run over", () => client.conversations.get(asking)?.state?.busy === false);
	step("an approval answered rule: the allowed command it keeps is said, and only that it was answered in an approval");

	// ---- An agent the carry-over makes (#1215): the copy of a template, made as a conversation is carried into the
	// project of its folder. One line, saying the carry-over made it, never the person, and nothing of its text.

	/** Waits for the next line after `from` that says the carry-over made an agent, and answers it. */
	const nextCarried = (since: number) =>
		until("a line saying the carry-over made an agent", () => logged.slice(since).split("\n").find((line) => line.includes(": made by the carry-over: ")));
	const CARRIED_TEXT = "Never write this line, or the launch on 2033-06-03, into engine.log";
	from = logged.length;
	const courier = (await client.call("agents.save", { agent: { name: "Courier", access: "read", cwd: work, instructions: CARRIED_TEXT, computer: { enabled: true, apps: ["com.example.notes"] } } })).id as string;
	await next(courier, from);
	from = logged.length;
	const carriedConversation = (await client.call("conversation.create", { agentId: courier })).id as number;
	const carriedLine = await nextCarried(from);
	assert.match(
		carriedLine,
		/agent \S+: made by the carry-over: access: none → read; computer use: off → on; computer apps: \+com\.example\.notes; name: changed; instructions: changed; folder: changed$/,
	);
	// The agent it made is the project's copy of the template, and it runs the conversation it was carried for.
	const carriedId = /agent (\S+): made by the carry-over: /.exec(carriedLine)![1]!;
	const agentsNow = () => client.events.agents?.agents as { id: string; template?: { id: string } }[] | undefined;
	await client.until("the agent the carry-over made", () => agentsNow()?.find((agent) => agent.id === carriedId));
	assert.equal(agentsNow()?.find((agent) => agent.id === carriedId)?.template?.id, courier, "the copy of the template");
	await client.until("the conversation's agent", () => (client.events.library?.conversations as { id: number; runsAs?: string }[] | undefined)?.find((row) => row.id === carriedConversation && row.runsAs === carriedId));
	for (const text of [CARRIED_TEXT, "2033-06-03"]) assert.ok(!logged.includes(text), `engine.log holds nothing of what the person wrote: ${text}`);
	await client.call("conversation.archive", { id: carriedConversation });
	step("an agent the carry-over made: a line saying so, with what it may reach, and none of its text");
} finally {
	client.close();
	await stop(engine);
}
