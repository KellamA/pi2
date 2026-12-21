// The default model for agents (#617, Settings › General): the model, and the thinking level, an agent with no model of
// its own starts each conversation on. A real engine on a throwaway data folder, driven over its socket with the demo
// model, as the app would drive it.
//
// Before a choice, the default is the model last picked in a conversation, as it always was. Once chosen, every way an
// agent is made starts on it: by hand, a duplicate, a project's default orchestrator, a project's New Agent and the
// orchestrator's `project_agents` `make`; an agent with a model of its own keeps it, and a conversation already started
// keeps the model it has. A choice switched off or whose provider is gone falls back, and the event says so and to what.
// That another program cannot make the choice is checked with the other settings in reachsettings.ts.

import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { AgentDoc, type ConversationId, createRegistry, Harness, LiveDoc, type Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
// What a submission commits, without the scheduler `Conversation.submit()` also resumes: no task runs in this process.
import { admitSubmission } from "../node_modules/@earendil-works/pi-durable/dist/harness/submissions.js";
import type { Transaction } from "../node_modules/@earendil-works/pi-durable/dist/session/transaction.js";
import { awakeStandIn, EngineClient, leaveOut, standInApp, stop, testKeychain } from "./patience.ts";

const home = mkdtempSync(join(tmpdir(), "pi2-agentdefault-"));
const work = realpathSync(mkdtempSync(join(tmpdir(), "pi2-agentdefault-work-")));
const main = join(import.meta.dirname, "..", "src", "main.ts");
const KEYCHAIN_SERVICE = testKeychain(`dev.pi2.credentials.test-agentdefault-${process.pid}`);
// The engine's whole environment, named here rather than inherited: no key, token, proxy, Node option or other setting of
// the shell that ran the test reaches it, so its only sign-ins are the test service's (none) and its only models the
// scripted demo ones. HOME is the real one, which `homedir()` and the Keychain's `security` take anyway, and through which
// the test Keychain service is found; PATH the system's own; no login shell.
// A second demo model to choose; this client stands for the app, whose requests these are (#513).
const env: NodeJS.ProcessEnv = {
	HOME: process.env.HOME,
	PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
	TMPDIR: process.env.TMPDIR,
	PI2_HOME: home,
	PI2_KEYCHAIN_SERVICE: KEYCHAIN_SERVICE,
	PI2_DEMO_TEXT_MODEL: "1",
	PI2_DEMO_TOKENS_PER_SECOND: "100000",
	PI2_LOGIN_SHELL: "off",
	PI2_AWAKE_PROGRAM: awakeStandIn(),
	PI2_AWAKE_POWER: "ac",
	PI2_APP_BUNDLE: standInApp(),
};

// Nothing here may reach a real provider (#1738, #1751): the models added by hand below are saved for OpenAI, signed out
// here, and a change to how models are built or routed could send them there. Each engine, at its first start and every
// restart, refuses in its own process every connection that is not to 127.0.0.1 or a Unix socket: at the socket, below
// fetch, the HTTP clients and TLS, so a redirect is refused too, and before any name is looked up. Each refusal is written
// down in a folder of the test's own, so the test fails naming where, even when the engine catches it and carries on.
const barrierFolder = mkdtempSync(join(tmpdir(), "pi2-agentdefault-barrier-"));
const refusedLog = join(barrierFolder, "refused.log");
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
	process.stderr.write("agentdefault.ts: refused a connection off loopback, to " + where + "\\n");
	const error = Object.assign(new Error("agentdefault.ts refused a connection off loopback, to " + where), { code: "ECONNREFUSED" });
	process.nextTick(() => this.destroy(error));
	return this;
};`;

/** Where the barrier refused a connection off loopback, in every engine of this test so far. */
function refusedOffLoopback(): string[] {
	try {
		return readFileSync(refusedLog, "utf8").split("\n").filter((line) => line !== "");
	} catch {
		return [];
	}
}

function assertStayedOnLoopback(when: string): void {
	assert.deepEqual(refusedOffLoopback(), [], `${when}, an engine tried to connect off loopback (refused by the test's barrier). Nothing in this test may reach a real provider: check where models are now sent.`);
}

let engine: ChildProcess | undefined;
// Before the folders are removed below: a refusal anywhere fails the run, after an assertion failed or a refusal was
// swallowed on the way to one too.
process.prependListener("exit", () => {
	const refused = refusedOffLoopback();
	if (refused.length === 0) return;
	process.stderr.write(`agentdefault.ts: refused connections off loopback, to ${refused.join(", ")}. Nothing in this test may reach a real provider: check where models are now sent.\n`);
	process.exitCode = 1;
});
process.on("exit", () => {
	if (engine !== undefined && engine.exitCode === null && engine.signalCode === null) engine.kill("SIGKILL");
	rmSync(home, { recursive: true, force: true });
	rmSync(work, { recursive: true, force: true });
	rmSync(barrierFolder, { recursive: true, force: true });
	try {
		while (true) execFileSync("/usr/bin/security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE], { stdio: "ignore" });
	} catch {
		// None left.
	}
});

function step(name: string): void {
	console.log(`ok  ${name}`);
}

type Ref = { provider: string; modelId: string };
const demo: Ref = { provider: "demo", modelId: "demo-1" };
const text: Ref = { provider: "demo", modelId: "demo-text" };

class Client extends EngineClient {
	get agentDefault(): any {
		return this.events.agentDefault;
	}
	agent(id: string): any {
		return this.events.agents?.agents?.find((agent: any) => agent.id === id);
	}
	agentNamed(name: string, projectId?: string): any {
		return this.events.agents?.agents?.find((agent: any) => agent.name === name && agent.projectId === projectId);
	}
	/** What a conversation runs on, once the engine has sent its state. */
	async runsOn(id: number): Promise<{ model: Ref | null; thinkingLevel: string | null }> {
		await this.call("conversation.open", { id });
		const state = await this.until(`conversation ${id}`, () => this.conversations.get(id)?.state);
		return { model: state.agent.model, thinkingLevel: state.agent.thinkingLevel };
	}
	/** A new conversation of `agentId`, and what it runs on. */
	async startWith(agentId: string): Promise<{ id: number; model: Ref | null; thinkingLevel: string | null }> {
		const { id } = await this.call("conversation.create", { agentId });
		return { id, ...(await this.runsOn(id)) };
	}
	items(id: number, kind: string): any[] {
		return this.conversations.get(id)?.items.filter((item: any) => item.kind === kind) ?? [];
	}
	/** Sends a message the demo model answers with a tool call, and returns that call's result once the answer is in. */
	async tool(id: number, message: string): Promise<any> {
		const count = this.items(id, "tool").length + 1;
		await this.call("submit", { id, text: message });
		return await this.until(`result of ${message}`, () => {
			const conv = this.conversations.get(id);
			const results = this.items(id, "tool");
			if (conv === undefined || conv.state.busy || results.length < count) return undefined;
			const after = conv.items.slice(conv.items.indexOf(results[count - 1]) + 1);
			return after.some((item: any) => item.kind === "assistant") ? results[count - 1] : undefined;
		});
	}
}

const sameRef = (a: Ref | null | undefined, b: Ref | null | undefined) => a?.provider === b?.provider && a?.modelId === b?.modelId;
const start = () => spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(barrier)}`, main], { env, stdio: ["ignore", "ignore", "inherit"] });
engine = start();
let client = await Client.connect(engine, home);
try {
	await client.until("the greeting", () => client.events.providers && client.events.agents && client.events.agentDefault);

	// ---- Before a choice: the model last picked in a conversation, else the demo model, as it always was

	assert.deepEqual({ ...client.agentDefault, event: undefined }, { event: undefined, model: null, thinkingLevel: null, using: demo, fellBack: false });
	assert.deepEqual(client.events.providers.defaultModel, demo);
	const picked = await client.startWith("forge");
	assert.deepEqual(picked.model, demo);
	await client.call("conversation.configure", { id: picked.id, model: text });
	await client.until("the default follows the model picked", () => sameRef(client.agentDefault.using, text) && sameRef(client.events.providers.defaultModel, text));
	assert.deepEqual((await client.startWith("forge")).model, text);
	await client.call("conversation.configure", { id: picked.id, model: demo });
	await client.until("and back", () => sameRef(client.agentDefault.using, demo));
	step("with no choice, an agent with no model starts on the model last picked in a conversation, as before");

	// ---- The choice, checked

	await assert.rejects(client.call("settings.setAgentDefault", {}), /model must be/);
	await assert.rejects(client.call("settings.setAgentDefault", { model: { provider: "demo" } }), /model must be/);
	await assert.rejects(client.call("settings.setAgentDefault", { model: { provider: "demo", modelId: "nope" } }), /Unknown model: demo\/nope/);
	await assert.rejects(client.call("settings.setAgentDefault", { model: text, thinkingLevel: "high" }), /has no thinking level high/);
	const chose = await client.call("settings.setAgentDefault", { model: text });
	assert.deepEqual(chose, { model: text, thinkingLevel: null, using: text, fellBack: false });
	await client.until("the event", () => sameRef(client.agentDefault.model, text) && sameRef(client.events.providers.defaultModel, text));
	assert.deepEqual(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).agentDefault, { model: text, thinkingLevel: null });
	step("settings.setAgentDefault refuses what is not a model, an unknown model and a thinking level the model has not; it keeps the choice and says so");

	// ---- Every way an agent is made starts on it

	// By hand: New Agent sends no model.
	const { id: byHand } = await client.call("agents.save", { agent: { name: "Helper" } });
	assert.equal(client.agent(byHand)?.model ?? (await client.until("Helper", () => client.agent(byHand))).model, null);
	assert.deepEqual((await client.startWith(byHand)).model, text);
	// A duplicate keeps the original's: none, so the default; and an agent with a model of its own keeps it.
	const { id: copy } = await client.call("agents.duplicate", { id: byHand });
	assert.equal((await client.until("the copy", () => client.agent(copy))).model, null);
	assert.deepEqual((await client.startWith(copy)).model, text);
	const { id: own } = await client.call("agents.save", { agent: { name: "Pinned", model: demo } });
	const { id: ownCopy } = await client.call("agents.duplicate", { id: own });
	await client.until("Pinned's copy", () => client.agent(ownCopy));
	assert.deepEqual((await client.startWith(own)).model, demo);
	assert.deepEqual((await client.startWith(ownCopy)).model, demo);
	// A conversation already started keeps the model it has.
	assert.deepEqual((await client.runsOn(picked.id)).model, demo);
	step("an agent made by hand, and its duplicate, start on the default; one with a model of its own, and its duplicate, keep it; a conversation already started keeps its model");

	// ---- What agents.save takes of an agent's own settings: types and shapes (#1012)

	const fields = { color: "teal", model: text, thinkingLevel: "high", mcpServers: ["notes"], delegates: ["scout"], codeMode: true, description: "A checked agent", instructions: "Write plainly" };
	const { id: checked } = await client.call("agents.save", { agent: { name: "Checked", ...fields } });
	const shows = () => client.agent(checked);
	await client.until("Checked", () => shows() && Object.entries(fields).every(([key, value]) => JSON.stringify(shows()[key]) === JSON.stringify(value)));
	// Each wrong value refused with its own words, and the agent afterwards exactly what it was (read back off the event).
	for (const [given, message] of [
		[{ color: { a: 1 } }, /Unknown colour/],
		[{ model: "gpt" }, /The model must be \{ provider, modelId \}/],
		[{ model: { provider: "x" } }, /The model must be/],
		[{ thinkingLevel: "huge" }, /The thinking level must be one of:/],
		[{ mcpServers: [1] }, /MCP servers must be a list/],
		[{ delegates: "all" }, /Delegates must be a list/],
		[{ codeMode: "yes" }, /codeMode must be true or false/],
		[{ description: "x".repeat(2_001) }, /The description is too long/],
	] as [Record<string, unknown>, RegExp][]) {
		await assert.rejects(client.call("agents.save", { agent: { id: checked, name: "Checked", ...given } }), message);
	}
	await client.until("unchanged by the refusals", () => shows() && Object.entries(fields).every(([key, value]) => JSON.stringify(shows()[key]) === JSON.stringify(value)));
	// The right values kept: a model ref with extra fields as its two fields alone, lists without duplicates, description
	// trimmed at exactly the bound.
	await client.call("agents.save", { agent: { id: checked, name: "Checked", color: "green", model: { provider: "demo", modelId: "demo-1", extra: 1 }, thinkingLevel: "off", mcpServers: ["notes", "web", "notes"], delegates: ["scout", "scout"], codeMode: false, description: "  Tidy  ", instructions: "Plain" } });
	await client.until("the good values kept", () =>
		shows() !== undefined &&
		shows().color === "green" &&
		sameRef(shows().model, demo) &&
		Object.keys(shows().model).length === 2 &&
		shows().thinkingLevel === "off" &&
		JSON.stringify(shows().mcpServers) === JSON.stringify(["notes", "web"]) &&
		JSON.stringify(shows().delegates) === JSON.stringify(["scout"]) &&
		shows().codeMode === false &&
		shows().description === "Tidy" &&
		shows().instructions === "Plain");
	// At exactly the bound it is kept.
	await client.call("agents.save", { agent: { id: checked, name: "Checked", description: "y".repeat(2_000) } });
	await client.until("the bound kept", () => shows()?.description === "y".repeat(2_000));
	step("agents.save refuses a colour, model, thinking level, list, codeMode or overlong description of the wrong shape, leaves the agent unchanged, and keeps the right ones");

	// A project: its default orchestrator, its New Agent, and the orchestrator's `make`.
	await leaveOut(client);
	const project = await client.call("projects.create", { folder: work });
	const O = project.conversation as number;
	assert.deepEqual((await client.runsOn(O)).model, text);
	const { id: added } = await client.call("projects.addAgent", { projectId: project.id, agent: { name: "Builder" } });
	assert.equal((await client.until("Builder", () => client.agent(added))).model, null);
	assert.deepEqual((await client.startWith(added)).model, text);
	const made = await client.tool(O, `/tool project_agents ${JSON.stringify({ action: "make", settings: { name: "Reviewer" } })}`);
	assert.equal(made.isError, false, made.text);
	assert.match(made.text, /^Made the agent Reviewer \(the default model, /);
	const reviewer = await client.until("Reviewer", () => client.agentNamed("Reviewer", project.id));
	assert.equal(reviewer.model, null);
	assert.deepEqual((await client.startWith(reviewer.id)).model, text);
	step("a project's default orchestrator, its New Agent and project_agents make start on the default");

	// ---- The thinking level chosen with it

	const { id: box } = await client.call("endpoints.save", { name: "Thinking Box", baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", models: [{ id: "thinker", reasoning: true }] });
	const thinker: Ref = { provider: box, modelId: "thinker" };
	const listed = await client.until("the thinker listed", () => client.events.providers.models.find((model: any) => model.provider === box && model.id === "thinker"));
	const level = (listed.thinkingLevels as string[]).find((one) => one !== "off");
	assert.ok(level !== undefined, `a reasoning model has thinking levels: ${JSON.stringify(listed.thinkingLevels)}`);
	assert.deepEqual(await client.call("settings.setAgentDefault", { model: thinker, thinkingLevel: level }), { model: thinker, thinkingLevel: level, using: thinker, fellBack: false });
	assert.deepEqual(await client.startWith(byHand).then(({ model, thinkingLevel }) => ({ model, thinkingLevel })), { model: thinker, thinkingLevel: level });
	// An agent's own thinking level wins over the default's.
	await client.call("agents.save", { agent: { id: copy, name: client.agent(copy).name, thinkingLevel: "off" } });
	await client.until("the copy thinks Off", () => client.agent(copy).thinkingLevel === "off");
	assert.deepEqual((await client.startWith(copy)).thinkingLevel, "off");
	step("the thinking level chosen with the default is what an agent with none of its own starts at; its own wins");

	// ---- Falling back

	// Its provider gone: the model last picked, at that model's own thinking level, and the event says so.
	await client.call("endpoints.remove", { id: box });
	await client.until("fell back", () => client.agentDefault.fellBack === true);
	assert.deepEqual({ ...client.agentDefault, event: undefined }, { event: undefined, model: thinker, thinkingLevel: level, using: demo, fellBack: true });
	assert.deepEqual(await client.startWith(byHand).then(({ model, thinkingLevel }) => ({ model, thinkingLevel })), { model: demo, thinkingLevel: null });
	// Switched off in the provider's models: the same.
	await client.call("settings.setAgentDefault", { model: text });
	await client.until("back on the text model", () => client.agentDefault.fellBack === false && sameRef(client.agentDefault.using, text));
	await client.call("providers.setHiddenModels", { id: "demo", hidden: ["demo-text"] });
	await client.until("fell back again", () => client.agentDefault.fellBack === true && sameRef(client.agentDefault.using, demo));
	assert.deepEqual(client.events.providers.defaultModel, demo);
	assert.deepEqual((await client.startWith(byHand)).model, demo);
	// Switched on again, it is the default again.
	await client.call("providers.setHiddenModels", { id: "demo", hidden: [] });
	await client.until("not falling back", () => client.agentDefault.fellBack === false && sameRef(client.agentDefault.using, text));
	assert.deepEqual((await client.startWith(byHand)).model, text);
	step("a default switched off, or whose provider is gone, falls back to the model last picked, and says so; switched on again, it is used again");

	// ---- A choice in a conversation no longer changes it; clearing it goes back to the model picked last

	const later = await client.startWith("forge");
	await client.call("conversation.configure", { id: later.id, model: demo });
	await client.until("the conversation is on the demo model", () => sameRef(client.conversations.get(later.id)?.state.agent.model, demo));
	assert.deepEqual((await client.startWith(byHand)).model, text);
	assert.deepEqual(await client.call("settings.setAgentDefault", { model: null }), { model: null, thinkingLevel: null, using: demo, fellBack: false });
	assert.deepEqual((await client.startWith(byHand)).model, demo);
	step("with a choice, picking a model in a conversation changes only that conversation; clearing the choice goes back to the model picked last");

	// ---- A model that ran on this Mac (#1736): never passed by for another

	const pack: Ref = { provider: "local", modelId: "pack-1736" };
	// What a run on it says: true on the Mac and on a paired phone, with no sign-in, set-up or toolbar named, since no
	// provider has it now and none can (#1738); nothing sent to another model, and Continue once another is chosen.
	const packWords = "pack-1736 ran in an earlier version of pi² on the Mac, and pi² runs no models itself now. pi² has not sent this to any other model. Choose another model in the conversation's model menu, then press Continue.";
	const localModels = join(home, "local-models.json");
	// That hosting is removed (#1738): no provider runs models here, and the list of them an older version left in the data
	// folder (kept through the restart below, as an upgrade leaves it) sets none up. One cannot be chosen anew, as any model
	// not offered cannot; only a choice stored before is held.
	writeFileSync(localModels, JSON.stringify({ engine: null, models: [{ id: pack.modelId, name: "A pack of #1736", pack: "pack-1736", path: join(work, "no-such-pack") }] }));
	assert.ok(!client.events.providers.providers.some((provider: any) => provider.id === "local"), "no provider runs models on this Mac");
	assert.ok(!client.events.providers.models.some((model: any) => model.provider === "local"), "and none of its models is offered");
	await assert.rejects(client.call("settings.setAgentDefault", { model: pack }), /Unknown model: local\/pack-1736/);
	assert.deepEqual({ ...client.agentDefault, event: undefined }, { event: undefined, model: null, thinkingLevel: null, using: demo, fellBack: false });
	assert.deepEqual((await client.startWith(byHand)).model, demo);
	step("with that hosting removed, no provider runs models on this Mac, and a model of it cannot be chosen as the default anew");
	// As an older version stored it: an agent's own model (agents.save takes any model), and a schedule of that agent.
	const { id: keeper } = await client.call("agents.save", { agent: { name: "Keeper", model: pack } });
	await client.until("Keeper", () => client.agent(keeper));
	const { id: round } = await client.call("schedules.save", { schedule: { title: "Keeper's round", agentId: keeper, prompt: "a scheduled round", repeat: { kind: "interval", minutes: 60 } } });
	// Stopped, and started again with it not set up here, its old list still in the data folder: what an engine with no
	// local runtime finds after an upgrade. The settings an older version wrote: it as the default for agents, switched off
	// in Models…, and as the model picked last in a conversation and in a chat.
	client.close();
	await stop(engine);
	// The list an older version kept of the models it ran here, left where it was, as the upgrade leaves it: not rewritten.
	const localModelsBefore = readFileSync(localModels, "utf8");
	const older = JSON.parse(readFileSync(join(home, "settings.json"), "utf8"));
	writeFileSync(join(home, "settings.json"), JSON.stringify({ ...older, agentDefault: { model: pack, thinkingLevel: null }, defaultModel: pack, lastChatModel: pack,
		hiddenModels: { ...older.hiddenModels, local: [pack.modelId] } }, null, "\t"));
	const settingsBefore = readFileSync(join(home, "settings.json"), "utf8");
	engine = start();
	client = await Client.connect(engine, home);
	await client.until("the greeting again", () => client.events.providers && client.events.agents && client.events.agentDefault && client.events.schedules);
	assert.ok(!client.events.providers.models.some((model: any) => model.provider === "local"), "the pack is not offered");
	assert.deepEqual({ ...client.agentDefault, event: undefined }, { event: undefined, model: pack, thinkingLevel: null, using: pack, fellBack: false });
	assert.deepEqual(client.events.providers.defaultModel, pack);
	const following = await client.startWith(byHand);
	assert.deepEqual(following.model, pack, "an agent with no model of its own starts on it, not on the model picked last");
	const { id: chat } = await client.call("conversation.create", { chat: true });
	assert.deepEqual((await client.runsOn(chat)).model, pack, "a new chat starts on it, not on another");
	const endsWithoutModel = (id: number) =>
		client.until(`conversation ${id} ended without a model`, () => {
			const state = client.conversations.get(id)?.state;
			return state?.busy === false && state.failure?.reason === "no_model" ? state : undefined;
		});
	await client.call("submit", { id: following.id, text: "stays on this Mac" });
	assert.equal((await endsWithoutModel(following.id)).failure.detail, packWords);
	assert.equal(client.items(following.id, "assistant").length, 0, "nothing answered it");
	assert.equal(readFileSync(join(home, "settings.json"), "utf8"), settingsBefore, "nothing the person chose is rewritten");
	assert.equal(readFileSync(localModels, "utf8"), localModelsBefore, "nor what an older version kept of the models it ran here");
	step("after an upgrade with a model that ran on this Mac gone, and switched off, the default for agents and a new chat stay on it; a message ends with no request and asks for another model; settings are not rewritten");

	// A schedule of an agent with no model of its own runs on that default: held, not on the model picked last.
	const { id: plainRound } = await client.call("schedules.save", { schedule: { title: "Helper's round", agentId: byHand, prompt: "a scheduled round on the default", repeat: { kind: "interval", minutes: 60 } } });
	await client.call("schedules.runNow", { id: plainRound });
	const plainRun = await client.until("the model-less schedule's conversation", () => client.events.schedules?.schedules.find((schedule: any) => schedule.id === plainRound)?.lastConversationId ?? undefined) as number;
	assert.deepEqual((await client.runsOn(plainRun)).model, pack, "a model-less agent's scheduled run starts on the held default");
	assert.equal((await endsWithoutModel(plainRun)).failure.detail, packWords);
	assert.equal(client.items(plainRun, "assistant").length, 0, "nothing answered it");
	assert.equal(readFileSync(join(home, "settings.json"), "utf8"), settingsBefore, "nothing the person chose is rewritten");
	step("after the upgrade, a schedule of an agent with no model of its own starts on the default that ran on this Mac and ends with no request");

	// Sub-chats started then, by `delegate` from the orchestrator's conversation (given a model of its own, so that it is
	// answered): one of an agent with no model of its own starts on the default, and one of an agent whose own model the
	// pack is, as an older version stored it, on that. Each ends before any request with nothing answering it, and
	// `delegate` says it did not finish.
	const orchestrator = client.events.agents.agents.find((agent: any) => agent.projectId === project.id && agent.role === "orchestrator");
	await client.call("agents.save", { agent: { id: orchestrator.id, name: orchestrator.name, model: demo } });
	await client.until("the orchestrator on the demo model", () => sameRef(client.agent(orchestrator.id)?.model, demo));
	assert.deepEqual((await client.runsOn(O)).model, demo);
	await client.call("agents.save", { agent: { id: added, name: client.agent(added).name, model: pack } });
	await client.until("Builder on the pack", () => sameRef(client.agent(added)?.model, pack));
	const answered = (id: number, count: number) =>
		client.until(`conversation ${id} answered`, () => {
			const state = client.conversations.get(id)?.state;
			return state?.busy === false && state.failure === null && client.items(id, "assistant").length >= count ? client.items(id, "assistant").at(-1) : undefined;
		});
	const heldSubChat = async (name: string, task: string): Promise<number> => {
		const handed = await client.tool(O, `/delegate ${name}: ${task}`);
		assert.match(handed.text, new RegExp(`^${name} did not finish the task \\(no_model`), handed.text);
		const sub = Number(/call delegate again with chat: (\d+)\./.exec(handed.text)?.[1]);
		assert.ok(Number.isInteger(sub), handed.text);
		assert.deepEqual((await client.runsOn(sub)).model, pack, `${name}'s sub-chat is on the pack`);
		assert.equal((await endsWithoutModel(sub)).failure.detail, packWords);
		assert.equal(client.items(sub, "assistant").length, 0, `nothing answered ${name}'s sub-chat`);
		return sub;
	};
	const onDefault = await heldSubChat("Reviewer", "on the default for agents");
	const onOwn = await heldSubChat("Builder", "on a model of its own");
	assert.equal(readFileSync(join(home, "settings.json"), "utf8"), settingsBefore, "nothing the person chose is rewritten");
	step("after the upgrade, a sub-chat of an agent on the default, or whose own model ran on this Mac and is gone, starts on it and ends with no request; delegate says it did not finish");

	// Another model chosen: agents start on it.
	assert.deepEqual(await client.call("settings.setAgentDefault", { model: text }), { model: text, thinkingLevel: null, using: text, fellBack: false });
	assert.deepEqual((await client.startWith(byHand)).model, text);
	// The held sub-chats carried on: on the default chosen, and on the model the agent is given in place of the pack.
	const carriedOn = async (sub: number, task: string) => {
		const handed = await client.tool(O, `/continue ${sub}: ${task}`);
		assert.equal(handed.isError, false, handed.text);
		assert.deepEqual((await client.runsOn(sub)).model, text);
		assert.equal((await answered(sub, 1)).model, text.modelId, `sub-chat ${sub} carried on on the model chosen`);
		assert.equal(client.items(sub, "assistant").length, 1);
	};
	await carriedOn(onDefault, "on the default chosen");
	await client.call("agents.save", { agent: { id: added, name: client.agent(added).name, model: text } });
	await client.until("Builder on the text model", () => sameRef(client.agent(added)?.model, text));
	await carriedOn(onOwn, "on the model it is given");
	step("another default chosen, or another model given to the agent, the held sub-chat carries on on it");
	// The schedule of the agent whose own model the pack is: started on the pack, not on the default for agents, and ended.
	const ranLast = () => client.events.schedules?.schedules.find((schedule: any) => schedule.id === round)?.lastConversationId ?? undefined;
	await client.call("schedules.runNow", { id: round });
	const scheduled = await client.until("the schedule's conversation", ranLast) as number;
	assert.deepEqual((await client.runsOn(scheduled)).model, pack);
	await endsWithoutModel(scheduled);
	assert.equal(client.items(scheduled, "assistant").length, 0, "nothing answered it");
	// The agent it runs as (Keeper's copy in the project its run was carried into) given another model: the next run is on
	// it, and answered.
	const runner = client.events.schedules.schedules.find((schedule: any) => schedule.id === round)?.projectAgentId ?? keeper;
	await client.call("agents.save", { agent: { id: runner, name: client.agent(runner).name, model: text } });
	await client.until("Keeper on the text model", () => sameRef(client.agent(runner)?.model, text));
	await client.call("schedules.runNow", { id: round });
	const rescheduled = await client.until("the schedule's next conversation", () => ranLast() !== scheduled && ranLast()) as number;
	assert.deepEqual((await client.runsOn(rescheduled)).model, text);
	await client.until("the next run answered", () => client.conversations.get(rescheduled)?.state.busy === false && client.items(rescheduled, "assistant").length > 0);
	step("a schedule of an agent whose own model ran on this Mac and is gone starts on it and ends, not on the default; once another is chosen it runs on that");

	// ---- A chat's own choices of a model that ran on this Mac, each by itself after a cold start (#1736)

	// Stopped, and started again with chat mode's settings as an older version left them, the default for agents and the
	// model last picked in a conversation an ordinary model a chat could fall back to.
	const settingsFile = join(home, "settings.json");
	const coldStart = async (chat: { defaultModel: Ref | null; last?: Ref }, stage?: () => Promise<void>): Promise<string> => {
		client.close();
		// Started above, and set again only here.
		await stop(engine!);
		// What the stopped engine's store is to hold as it starts again, written while no engine has it open.
		await stage?.();
		const stored = JSON.parse(readFileSync(settingsFile, "utf8"));
		delete stored.lastChatModel;
		writeFileSync(settingsFile, JSON.stringify({ ...stored, agentDefault: { model: text, thinkingLevel: null }, defaultModel: text, chat: { ...stored.chat, defaultModel: chat.defaultModel },
			...(chat.last === undefined ? {} : { lastChatModel: chat.last }) }, null, "\t"));
		const written = readFileSync(settingsFile, "utf8");
		engine = start();
		client = await Client.connect(engine, home);
		await client.until("the greeting after a cold start", () => client.events.providers && client.events.agents && client.events.agentDefault && client.events.chat);
		assert.ok(!client.events.providers.models.some((model: any) => model.provider === "local"), "the pack is not offered");
		assert.deepEqual(client.agentDefault.using, text, "the default for agents is an ordinary model, there to fall back to");
		return written;
	};
	// A new chat on the pack: its message ends before any request, with nothing answering it on the model a chat would
	// otherwise fall back to; it says to choose another model and press Continue, and doing that is answered there. That
	// choice is the model last picked in a chat from then on, so the next new chat starts on it.
	const heldChat = async (which: string, fallback: Ref, settingsBefore: string) => {
		const { id } = await client.call("conversation.create", { chat: true });
		assert.deepEqual((await client.runsOn(id)).model, pack, `${which}: a new chat starts on it, not on ${fallback.modelId}`);
		await client.call("submit", { id, text: `a private chat, ${which}` });
		const ended = await endsWithoutModel(id);
		assert.equal(ended.failure.detail, packWords, which);
		assert.deepEqual(ended.agent.model, pack, `${which}: the chat still says the pack`);
		assert.equal(client.items(id, "assistant").length, 0, `${which}: nothing answered it, on ${fallback.modelId} or any other model`);
		assert.equal(readFileSync(settingsFile, "utf8"), settingsBefore, `${which}: nothing the person chose is rewritten`);
		// An ordinary chat, on a model chosen as it is made, is answered meanwhile: the engine answers chats at all.
		const { id: ordinary } = await client.call("conversation.create", { chat: true, model: fallback });
		assert.deepEqual((await client.runsOn(ordinary)).model, fallback);
		await client.call("submit", { id: ordinary, text: `an ordinary chat, ${which}` });
		assert.equal((await answered(ordinary, 1)).model, fallback.modelId, `${which}: an ordinary chat is answered`);
		// Another model chosen for the held chat, as its message says: Continue is answered on that one, not the fallback.
		await client.call("conversation.configure", { id, model: demo });
		await client.until(`${which}: the chat on the demo model`, () => sameRef(client.conversations.get(id)?.state.agent.model, demo));
		await client.call("continue", { id });
		assert.equal((await answered(id, 1)).model, demo.modelId, `${which}: carried on on the model chosen`);
		assert.equal(client.items(id, "assistant").length, 1);
		const { id: next } = await client.call("conversation.create", { chat: true });
		assert.deepEqual((await client.runsOn(next)).model, demo, `${which}: the next new chat starts on the model chosen in its place`);
	};

	// ---- A wait an older version left to ask its model on this Mac again, after a cold start (#1736)

	// A run on a model pi² ran here that stopped kept, as it waited to ask it again, the line to add as the wait ended:
	// that the model was started again. Nothing runs one now (#1738), so that line is never added; the run is held at once.
	// Staged in the stopped engine's own store, as an upgrade finds it: the conversation on the pack started above, with a
	// line that older version added, an unrelated line, and a message sent to steer during the wait; and the chat on the
	// pack, whose wait kept a line of another kind. Nothing here runs a task: the store's scheduler is never resumed in
	// this process, and its models have no provider.
	const startedAgain = "The model on this Mac stopped and was started again. Carrying on.";
	const localRetry = { kind: "pi2.localRetry", data: { text: startedAgain } };
	const unrelated = { kind: "pi2.networkResumed", data: { text: "The network is back. Carried on after waiting 3 seconds." } };
	const otherKind = { kind: "pi2.networkResumed", data: { text: "The provider answered again. Carried on after waiting 2 seconds." } };
	const shown = (id: number): string[] => client.conversations.get(id)?.items.flatMap((item: any) => ["user", "assistant", "marker"].includes(item.kind) ? [`${item.kind}: ${item.text}`] : []) ?? [];
	await client.runsOn(following.id);
	await client.runsOn(chat);
	const followingBefore = shown(following.id), chatBefore = shown(chat);
	const stageWaits = async () => {
		const store = await Harness.open(await openNodeSqliteStorage(join(home, "session.sqlite")), { registry: createRegistry(), models: createModels() }, BACKGROUND_CONTEXT);
		try {
			const modes = { steeringMode: "one-at-a-time", followUpMode: "one-at-a-time" } as const;
			const waiting = async (id: number, input: string, notice: typeof localRetry, steer?: string) => {
				const conversation = id as unknown as ConversationId;
				await store.commit(async (tx) => {
					await admitSubmission(tx, conversation, { type: "input", content: input }, Date.now(), modes);
					const staged = tx as Tx & Pick<Transaction, "stagedTasks" | "setTask">;
					const run = staged.stagedTasks().find((task) => task.kind === "pi.generation");
					assert.ok(run !== undefined, "the input started a run");
					// The model the staged run asks as its wait ends is the one stored for the conversation: the pack, as it was
					// when the older version stopped. Read here, in the store, since what a client is sent of a project's
					// conversation once no run is under way is the model its next message would take (`followedModel`).
					const stored = (await tx.doc(AgentDoc, conversation)).model;
					assert.deepEqual({ provider: stored?.provider, modelId: stored?.modelId }, pack, `conversation ${id}'s staged run is on the pack`);
					// Its wait over as the engine starts, its first attempt stopped as a local engine's did.
					const until = Date.now();
					staged.setTask({ ...run, state: { status: "sleeping", until, checkpoint: { phase: "retry", attempt: 1, until, localRetries: 1, notice } } });
					(await tx.doc(LiveDoc, conversation)).generation = { attempt: 1, retry: { at: until, error: "connection lost" } };
				}, BACKGROUND_CONTEXT);
				if (steer !== undefined) await store.commit((tx) => admitSubmission(tx, conversation, { type: "input", content: steer, whenBusy: "steer" }, Date.now(), modes), BACKGROUND_CONTEXT);
			};
			await store.commit(async (tx) => {
				for (const line of [localRetry, unrelated]) await tx.appendEntry(following.id as unknown as ConversationId, line);
			}, BACKGROUND_CONTEXT);
			await waiting(following.id, "carry on after the wait", localRetry, "sent during the wait");
			await waiting(chat, "a chat that waited", otherKind);
		} finally {
			await store.close(BACKGROUND_CONTEXT);
		}
	};
	const resumedSettings = await coldStart({ defaultModel: pack }, stageWaits);
	// The conversation of a model-less agent in a project follows the default for agents, which the cold start sets to the
	// text model: what it is sent of the model is the run's while the run goes, and the text model's once the run has
	// ended, so it is read here only to open it. What its run was on is what pi durable named as it stopped it, the pack.
	await client.runsOn(following.id);
	assert.deepEqual((await client.runsOn(chat)).model, pack);
	const resumed = await endsWithoutModel(following.id);
	assert.equal(resumed.failure.detail, packWords);
	assert.deepEqual(resumed.agent.model, text, "its next message takes the default for agents chosen");
	// What it had is kept, the line the older version added among it; the steer is placed as the wait ends, as before
	// (#324); and no new line says the model was started again.
	assert.deepEqual(shown(following.id), [...followingBefore, `marker: ${startedAgain}`, `marker: ${unrelated.data.text}`, "user: carry on after the wait", "user: sent during the wait"]);
	assert.equal(shown(following.id).filter((line) => line === `marker: ${startedAgain}`).length, 1, "no line says the model was started again");
	// A line of another kind kept by a wait is added as it ends, as before.
	assert.equal((await endsWithoutModel(chat)).failure.reason, "no_model");
	assert.deepEqual(shown(chat), [...chatBefore, "user: a chat that waited", `marker: ${otherKind.data.text}`]);
	assert.equal(readFileSync(settingsFile, "utf8"), resumedSettings, "nothing the person chose is rewritten");
	step("after a cold start, a run on a model that ran on this Mac, waiting to ask it again, is held with no line that it was started again; its transcript, other lines and a steer sent meanwhile are kept as before");

	// Chat mode's default model alone: no model last picked in a chat, the default for agents to fall back to.
	await heldChat("chat mode's default", text, resumedSettings);
	step("after a cold start, a chat mode default that ran on this Mac starts a new chat on it; its message ends with no request and asks for another model, which is then answered");

	// The model last picked in a chat alone, with an ordinary chat default to fall back to.
	await heldChat("the model last picked in a chat", text, await coldStart({ defaultModel: text, last: pack }));
	step("after a cold start, a model last picked in a chat that ran on this Mac starts a new chat on it, not on chat mode's default; its message ends with no request, and another chosen is answered");

	// Both, with the default for agents to fall back to; then another default chosen in Settings › Chat in their place,
	// which forgets the model last picked in a chat (the demo model, picked above), so the next new chat starts on it.
	await heldChat("chat mode's default and the model last picked in a chat", text, await coldStart({ defaultModel: pack, last: pack }));
	await client.call("chat.set", { defaultModel: text });
	await client.until("chat mode's default chosen", () => sameRef(client.events.chat?.defaultModel, text));
	const chosen = JSON.parse(readFileSync(settingsFile, "utf8"));
	assert.equal(chosen.lastChatModel, undefined, "the model last picked in a chat is forgotten");
	const { id: onChosen } = await client.call("conversation.create", { chat: true });
	assert.deepEqual((await client.runsOn(onChosen)).model, text, "a new chat starts on the default chosen");
	await client.call("submit", { id: onChosen, text: "on the chat default chosen" });
	assert.equal((await answered(onChosen, 1)).model, text.modelId);
	step("after a cold start with both a chat default and a model last picked in a chat that ran on this Mac, a new chat is held on it; another chat default chosen in Settings is then the one new chats start and are answered on");

	// The same two of an ordinary provider, not offered now: passed by as before, and the chat answered on the default for agents.
	const retired: Ref = { provider: "demo", modelId: "demo-retired" };
	await coldStart({ defaultModel: retired, last: { ...retired, modelId: "demo-retired-last" } });
	const { id: passedBy } = await client.call("conversation.create", { chat: true });
	assert.deepEqual((await client.runsOn(passedBy)).model, text, "an ordinary model not offered is passed by");
	await client.call("submit", { id: passedBy, text: "an ordinary chat after a cold start" });
	assert.equal((await answered(passedBy, 1)).model, text.modelId);
	step("after a cold start, a chat default and a model last picked in a chat of an ordinary provider, not offered, are passed by and the chat answered as before");

	// ---- A model added by hand that pi² cannot set up now (#1751): held as one that ran on this Mac is

	// Saved for OpenAI, which is signed out here, so nothing could reach it: one in an API no model of OpenAI's list speaks,
	// which pi² cannot set up and leaves saved and unoffered, and one it can still set up from a model of that list.
	const held: Ref = { provider: "openai", modelId: "gpt-held-1751" };
	const buildable: Ref = { provider: "openai", modelId: "gpt-kept-1751" };
	const saved = (id: string, more: object) => ({ id, name: id, basedOn: "a-model-the-library-dropped", contextWindow: 100_000, maxTokens: 4096, vision: false, thinkingLevels: [], addedAt: 1, ...more });
	const restart = async (patch: Record<string, unknown>) => {
		client.close();
		await stop(engine!);
		writeFileSync(join(home, "added-models.json"), JSON.stringify({ openai: [
			saved(held.modelId, { model: { id: held.modelId, api: "an-api-no-model-of-openai-speaks" } }),
			saved(buildable.modelId, { basedOn: getBuiltinModels("openai")[0]!.id }),
		] }));
		writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(readFileSync(settingsFile, "utf8")), ...patch }, null, "\t"));
		engine = start();
		client = await Client.connect(engine, home);
		await client.until("the greeting after a restart", () => client.events.providers && client.events.agents && client.events.agentDefault);
	};
	// The default for agents and the model picked last in a chat on it; the model picked last in a conversation, which the
	// default falls back to, is the one OpenAI can set up but is signed out of, so the demo model after it, which answers.
	const hiddenBefore = JSON.parse(readFileSync(settingsFile, "utf8")).hiddenModels ?? {};
	await restart({ agentDefault: { model: held, thinkingLevel: null }, defaultModel: buildable, lastChatModel: held, hiddenModels: { ...hiddenBefore, openai: [held.modelId] } });
	// Switched off in Models…, it is passed by as any model switched off is; so is the one OpenAI is signed out of.
	assert.deepEqual({ ...client.agentDefault, event: undefined }, { event: undefined, model: held, thinkingLevel: null, using: demo, fellBack: true });
	assert.deepEqual((await client.startWith(byHand)).model, demo);
	assertStayedOnLoopback("With a model added by hand to OpenAI switched off");
	step("a default added by hand that pi² cannot set up is passed by when switched off, and so is one it can set up whose provider is signed out");

	await restart({ hiddenModels: hiddenBefore });
	const settingsHeld = readFileSync(settingsFile, "utf8");
	// The app and a paired phone are clients of the same engine: each is told the same.
	const second = await Client.connect(engine, home);
	try {
		for (const each of [client, second]) {
			await each.until("the default for agents", () => each.events.providers && each.agentDefault);
			assert.deepEqual({ ...each.agentDefault, event: undefined }, { event: undefined, model: held, thinkingLevel: null, using: held, fellBack: false });
			assert.deepEqual(each.events.providers.defaultModel, held);
			assert.ok(!each.events.providers.models.some((model: any) => model.provider === "openai"), "nothing of OpenAI is offered");
		}
		const onHeld = await client.startWith(byHand);
		assert.deepEqual(onHeld.model, held, "an agent with no model of its own starts on it, not on the demo model");
		const { id: heldChat } = await client.call("conversation.create", { chat: true });
		assert.deepEqual((await client.runsOn(heldChat)).model, held, "a new chat starts on it");
		await client.call("submit", { id: onHeld.id, text: "only on the model chosen" });
		const words = "gpt-held-1751 was added by hand to OpenAI, and pi² cannot set it up from what is saved of it now. pi² has not sent this to any other model. Choose another model from the toolbar, then press Continue.";
		assert.equal((await endsWithoutModel(onHeld.id)).failure.detail, words);
		assert.equal(client.items(onHeld.id, "assistant").length, 0, "nothing answered it");
		await second.call("conversation.open", { id: onHeld.id });
		const seen = await second.until("the other client's state", () => second.conversations.get(onHeld.id)?.state);
		assert.deepEqual([seen.failure?.reason, seen.failure?.detail, seen.agent.model], ["no_model", words, held], "the other client is told the same");
		assert.equal(readFileSync(settingsFile, "utf8"), settingsHeld, "nothing the person chose is rewritten");
		assertStayedOnLoopback("With a model added by hand to OpenAI held");
		step("a default and a chat's model added by hand that pi² cannot set up are held: a message ends with no request and no other model, and both clients are told so");

		// Another model chosen for the conversation: Continue runs on it.
		await client.call("conversation.configure", { id: onHeld.id, model: text });
		await client.call("continue", { id: onHeld.id });
		await client.until("answered on the model chosen", () => {
			const state = client.conversations.get(onHeld.id)?.state;
			return state?.busy === false && state.failure === null && client.items(onHeld.id, "assistant").length === 1;
		});
		// Removed in Models…, it is no longer saved, and passed by as before, for the model picked last in a conversation:
		// the one just chosen there.
		await client.call("providers.removeModel", { provider: "openai", id: held.modelId });
		for (const each of [client, second]) await each.until("fell back once removed", () => each.agentDefault.fellBack === true && sameRef(each.agentDefault.using, text));
		assert.deepEqual(await client.call("settings.setAgentDefault", { model: text }), { model: text, thinkingLevel: null, using: text, fellBack: false });
		assert.deepEqual((await client.startWith(byHand)).model, text);
		step("once another model is chosen the conversation runs on it; removed in Models…, the added model is passed by as before");
	} finally {
		second.close();
	}
	assertStayedOnLoopback("Through every start and restart");
	step("no engine, at any start or restart, tried to connect off loopback");
} finally {
	client.close();
	await stop(engine);
}
