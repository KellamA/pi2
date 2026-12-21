// A project's conversation runs on the model and thinking of the agent it runs as, read at each message (#726;
// docs/projects.md 3.4): a real engine on a throwaway data folder, driven over its socket with the demo models and a
// stand-in provider on 127.0.0.1, as an app would drive it.
//
// A project agent's model is changed with two of its conversations existing, one idle and one in the middle of a run:
// the idle one says the new model at once and its next message runs on it; the running one finishes on the old one and
// runs on the new one after. The orchestrator's conversation follows its agent the same way. A conversation given a
// model of its own through the socket (`ownModel`), a chat and a conversation in no project keep theirs. A model chosen
// with Carry on with… holds for that run alone, and is not remembered as the default for agents.

import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EngineClient, leaveOut, standInApp, stop, testKeychain } from "./patience.ts";

const home = mkdtempSync(join(tmpdir(), "pi2-agentmodel-"));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi2-agentmodel-work-")));
const main = join(import.meta.dirname, "..", "src", "main.ts");
const KEYCHAIN_SERVICE = testKeychain(`dev.pi2.credentials.test-agentmodel-${process.pid}`);
process.env.PI2_DEMO_TOKENS_PER_SECOND ??= "100000";
const summaryGate = join(scratch, "summary");
// The engine is given only these of this process's variables, by name, as in addedmodels.ts: no provider's key or sign-in,
// no proxy, no Node options, nothing else that could change where or how it connects. HOME stays this Mac's: the test
// Keychain service is found through it.
const KEPT = ["PATH", "HOME", "TMPDIR", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "PI2_RUN"];
const env: NodeJS.ProcessEnv = { ...Object.fromEntries(KEPT.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]])),
	PI2_HOME: home, PI2_KEYCHAIN_SERVICE: KEYCHAIN_SERVICE, PI2_LOGIN_SHELL: "off", PI2_DEMO_TEXT_MODEL: "1",
	PI2_DEMO_TOKENS_PER_SECOND: process.env.PI2_DEMO_TOKENS_PER_SECOND, PI2_DEMO_COMPACTION_GATE: summaryGate, PI2_APP_BUNDLE: standInApp() };

// Nothing here may reach a real provider (#1738, #1751): a model below is added by hand to OpenAI, signed out here, and a
// change to how models are built or routed could send it there. Each engine, at its first start and its restart, refuses
// in its own process every connection that is not to 127.0.0.1 or a Unix socket: at the socket, below fetch, the HTTP
// clients and TLS, so a redirect is refused too, and before any name is looked up. It says where on its standard error,
// which is this test's, and leaves a mark in a folder of the test's own, so the test fails even when the engine catches
// the refusal and carries on.
const barrierFolder = mkdtempSync(join(tmpdir(), "pi2-agentmodel-barrier-"));
const refusedMark = join(barrierFolder, "refused.log");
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
	fs.appendFileSync(${JSON.stringify(refusedMark)}, where + "\\n");
	process.stderr.write("agentmodel.ts: refused a connection off loopback, to " + where + "\\n");
	const error = Object.assign(new Error("agentmodel.ts refused a connection off loopback, to " + where), { code: "ECONNREFUSED" });
	process.nextTick(() => this.destroy(error));
	return this;
};`;
const start = () => spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(barrier)}`, main], { env, stdio: ["ignore", "ignore", "inherit"] });

function assertStayedOnLoopback(when: string): void {
	assert.ok(!existsSync(refusedMark), `${when}, an engine tried to connect off loopback (refused by the test's barrier, which named where above). Nothing in this test may reach a real provider: check where models are now sent.`);
}

/** Lets every command still waiting go, so that none outlives the test. */
const all = join(scratch, "all-gates");
let engine: ChildProcess | undefined;
// Before the folders are removed below: a refusal anywhere fails the run, after an assertion failed or a refusal was
// swallowed on the way to one too.
process.prependListener("exit", () => {
	if (!existsSync(refusedMark)) return;
	process.stderr.write("agentmodel.ts: an engine tried to connect off loopback, where the lines above say. Nothing in this test may reach a real provider: check where models are now sent.\n");
	process.exitCode = 1;
});
process.on("exit", () => {
	writeFileSync(all, "");
	if (engine !== undefined && engine.exitCode === null && engine.signalCode === null) engine.kill("SIGKILL");
	rmSync(home, { recursive: true, force: true });
	rmSync(scratch, { recursive: true, force: true });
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

// The stand-in provider: a request whose last message is "carry on here" is refused once, for an hour, which the
// engine waits for; everything else is answered with a line of its own.
const requests: Record<string, number> = {};
const standIn = createServer((request, response) => {
	if (request.method === "GET" && request.url === "/v1/models") {
		response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "stand-in", object: "model" }] }));
		return;
	}
	let body = "";
	request.setEncoding("utf8").on("data", (chunk: string) => (body += chunk));
	request.on("end", () => {
		const users = (JSON.parse(body).messages as { role: string; content: unknown }[]).filter((m) => m.role === "user");
		const last = users.at(-1)?.content;
		const prompt = typeof last === "string" ? last : (last as { text?: string }[]).map((part) => part.text ?? "").join("");
		const n = requests[prompt] ?? 0;
		requests[prompt] = n + 1;
		if (prompt === "carry on here" && n === 0) {
			const refusal = { error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit. Please try again later." } };
			response.writeHead(429, { "content-type": "application/json", "retry-after": "3600" }).end(JSON.stringify(refusal));
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream" });
		const chunk = (delta: object, finish: string | null) =>
			response.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "stand-in", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
		chunk({ role: "assistant", content: `The stand-in answered ${prompt}.` }, null);
		chunk({}, "stop");
		response.end("data: [DONE]\n\n");
	});
});
await new Promise<void>((resolve) => standIn.listen(0, "127.0.0.1", resolve));
const standInUrl = `http://127.0.0.1:${(standIn.address() as { port: number }).port}/v1`;

type Item = { kind: string; text: string; stop?: string; model?: string | null };
class Client extends EngineClient {
	agent(id: string): any {
		return this.events.agents?.agents?.find((agent: any) => agent.id === id);
	}
	state(id: number): any {
		return this.conversations.get(id)?.state;
	}
	/** What the engine says conversation `id` runs on now, or at its next message. */
	model(id: number): Ref | undefined {
		return this.state(id)?.agent.model;
	}
	answers(id: number): Item[] {
		return (this.conversations.get(id)?.items ?? []).filter((item: Item) => item.kind === "assistant" && item.stop === "stop");
	}
	async open(id: number): Promise<void> {
		await this.call("conversation.open", { id });
		await this.until(`conversation ${id} open`, () => this.state(id));
	}
	/** Sends a message and answers the model that wrote the answer, once the run has ended. */
	async answeredBy(id: number, message: string): Promise<string | null | undefined> {
		const before = this.answers(id).length;
		await this.call("submit", { id, text: message });
		return (await this.until(`the answer to ${message}`, () => (this.answers(id).length > before && this.state(id)?.busy === false ? this.answers(id).at(-1) : undefined))).model;
	}
	/** Saves an agent's model and thinking level, as the hub's menus and the agent's page do (`agents.save`). */
	async setModel(agentId: string, model: Ref, thinkingLevel?: string): Promise<void> {
		await this.call("agents.save", { agent: { id: agentId, name: this.agent(agentId).name, model, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) } });
		await this.until(`${agentId} saved`, () => this.agent(agentId)?.model?.modelId === model.modelId && (thinkingLevel === undefined || this.agent(agentId)?.thinkingLevel === thinkingLevel));
	}
}

const same = (a: Ref | null | undefined, b: Ref) => a?.provider === b.provider && a?.modelId === b.modelId;

// A model added by hand to OpenAI (signed out here, so nothing could reach it), saved in an API no model of OpenAI's list
// speaks: pi² cannot set it up, and leaves it saved and unoffered (#1751).
const added: Ref = { provider: "openai", modelId: "gpt-held-1751" };
writeFileSync(join(home, "added-models.json"), JSON.stringify({ openai: [{ id: added.modelId, name: added.modelId, basedOn: "a-model-the-library-dropped",
	contextWindow: 100_000, maxTokens: 4096, vision: false, thinkingLevels: [], addedAt: 1, model: { id: added.modelId, api: "an-api-no-model-of-openai-speaks" } }] }));

engine = start();
let c = await Client.connect(engine, home);
try {
	await c.until("first events", () => c.events.providers && c.events.agents && c.events.projects);

	// ---- In no project, and chats: their own model, as before

	// A template's conversation in no project: the project carrying over made for it is deleted (`leaveOut`).
	const plain = (await c.call("conversation.create", { agentId: "atlas" })).id as number;
	await leaveOut(c);
	const chat = (await c.call("conversation.create", { chat: true })).id as number;
	await c.open(plain);
	await c.open(chat);
	const plainBefore = c.model(plain)!;
	const chatBefore = c.model(chat)!;
	assert.ok(same(plainBefore, demo) && same(chatBefore, demo), `both start on the demo model: ${JSON.stringify([plainBefore, chatBefore])}`);

	// ---- A project agent with two conversations, one idle and one in the middle of a run

	const project = await c.call("projects.create", { folder: scratch });
	const projectId = project.id as string;
	const orchestrator = project.conversation as number;
	const builder = (await c.call("projects.addAgent", { projectId, agent: { name: "Builder", model: demo, access: "full" } })).id as string;
	await c.until("Builder", () => c.agent(builder));
	const idle = (await c.call("conversation.create", { agentId: builder })).id as number;
	const busy = (await c.call("conversation.create", { agentId: builder })).id as number;
	// One given a model of its own through the socket keeps it (`ownModel`): the app never does this in a project.
	const own = (await c.call("conversation.create", { agentId: builder, model: demo })).id as number;
	for (const id of [idle, busy, own, orchestrator]) await c.open(id);
	assert.equal(await c.answeredBy(idle, "hello"), "demo-1");
	assert.equal(await c.answeredBy(own, "hello"), "demo-1");

	const gate = join(scratch, "gate");
	await c.call("submit", { id: busy, text: `/bash until [ -e '${gate}' ] || [ -e '${all}' ]; do sleep 0.05; done; echo built` });
	await c.until("the command running", () => c.state(busy)?.busy === true && c.state(busy)?.tools.some((tool: any) => tool.name === "bash" && tool.status === "running"));

	await c.setModel(builder, text, "low");
	// What the engine sends for each is what it runs on next: the idle one the agent's new model at once, the running one
	// the model its run has.
	await c.until("the idle one says the agent's new model", () => same(c.model(idle), text) && c.state(idle).agent.thinkingLevel === "low");
	assert.ok(same(c.model(busy), demo), "the running one says the model its run has");
	assert.ok(same(c.model(own), demo), "one with a model of its own keeps it");
	assert.equal(await c.answeredBy(idle, "again"), "demo-text", "the idle one's next message runs on the new model");
	assert.equal(c.state(idle).agent.thinkingLevel, "low");
	assert.ok(same(c.model(busy), demo) && c.state(busy).busy === true, "the running one is still on its old model");
	step("an agent's model changed: its idle conversation says the new one at once and its next message runs on it");

	writeFileSync(gate, "");
	await c.until("the run finished", () => c.state(busy)?.busy === false && c.answers(busy).length > 0);
	assert.equal(c.answers(busy).at(-1)!.model, "demo-1", "the run finished on the model it started on");
	await c.until("then it says the agent's model", () => same(c.model(busy), text));
	assert.equal(await c.answeredBy(busy, "and now"), "demo-text", "and its next message runs on the new one");
	assert.equal(await c.answeredBy(own, "still"), "demo-1", "one with a model of its own keeps it");
	step("a conversation working as its agent's model changed finishes on the old model, and runs on the new one after");

	// Manual compaction holds a queued input without a live run. Its completion drains the queue without another submit.
	await c.setModel(builder, demo, "high");
	assert.equal(await c.answeredBy(busy, `/compaction-history ${"keep context long enough for a cut ".repeat(2_800)}`), "demo-1");
	writeFileSync(summaryGate, "succeed");
	await c.call("conversation.compact", { id: busy });
	await c.until("the manual summary is waiting", () => existsSync(`${summaryGate}.started`));
	const queuedGate = join(scratch, "queued-gate");
	const { submissionId } = await c.call("submit", { id: busy, text: `/bash until [ -e '${queuedGate}' ] || [ -e '${all}' ]; do sleep 0.05; done; echo queued` });
	const queuedStatus = async () => (await c.call("submission.get", { id: busy, submissionId })).submission;
	assert.equal((await queuedStatus()).status, "queued");
	await c.setModel(builder, text, "low");
	c.close();
	await stop(engine);
	engine = start();
	c = await Client.connect(engine, home);
	for (const id of [busy, orchestrator, plain, chat]) await c.open(id);
	assert.equal((await queuedStatus()).status, "queued", "the same input is queued after restart");
	rmSync(summaryGate);
	await c.until("the queued input's command running", () => c.state(busy)?.busy === true && c.state(busy)?.tools.some((tool: any) => tool.name === "bash" && tool.status === "running"));
	// While busy the state reports the model and thinking actually written at placement, not the idle preview.
	assert.deepEqual({ model: c.model(busy), thinking: c.state(busy).agent.thinkingLevel }, { model: text, thinking: "low" });
	writeFileSync(queuedGate, "");
	const answered = await c.until("the queued submission answered", () => c.state(busy)?.busy === false && c.answers(busy).at(-1)?.text.includes("queued") && c.answers(busy).at(-1));
	assert.equal(answered.model, "demo-text");
	step("a queued input placed after restart runs on its agent's new model and thinking level");

	// The orchestrator's conversation follows its agent: the hub's bar changes the agent alone.
	const orchestratorId = (await c.call("projects.list")).projects.find((row: any) => row.id === projectId).orchestratorId as string;
	assert.equal(await c.answeredBy(orchestrator, "hello"), "demo-1");
	await c.setModel(orchestratorId, text);
	await c.until("the orchestrator's conversation says its agent's model", () => same(c.model(orchestrator), text));
	assert.equal(await c.answeredBy(orchestrator, "again"), "demo-text");
	step("the orchestrator's conversation follows its agent's model");

	// The template the conversation in no project runs as, and chat mode, are not the project's agents.
	await c.setModel("atlas", text);
	assert.ok(same(c.model(plain), plainBefore), "a conversation in no project keeps its own model");
	assert.ok(same(c.model(chat), chatBefore), "a chat keeps its own model");
	assert.equal(await c.answeredBy(plain, "hello"), "demo-1");
	assert.equal(await c.answeredBy(chat, "hello"), "demo-1");
	step("a conversation in no project and a chat keep their own models");

	// ---- A model that ran on this Mac, no longer there (#1736): held, never passed by for another

	// As stored before that hosting was removed (agents.save takes any model), and not set up here, under the same id as
	// an endpoint's model, which must not take its place.
	const pack: Ref = { provider: "local", modelId: "stand-in" };
	const { id: replacement } = await c.call("endpoints.save", { name: "Replacement", baseUrl: standInUrl, api: "openai-completions", models: [{ id: "stand-in" }] });
	await c.until("the replacement offered", () => c.events.providers.models.some((model: any) => model.provider === replacement));
	const onEndpoint: Ref = { provider: replacement, modelId: "stand-in" };
	// Opened again since the restart, to be sent its state.
	await c.open(idle);
	await c.setModel(builder, pack);
	await c.setModel(orchestratorId, pack);
	await c.until("both say the pack, not the default for agents", () => same(c.model(idle), pack) && same(c.model(orchestrator), pack), 60_000);
	const asked = () => Object.values(requests).reduce((sum, n) => sum + n, 0);
	for (const [id, message] of [[idle, "a worker's private task"], [orchestrator, "an orchestrator's private task"]] as [number, string][]) {
		const [before, askedBefore] = [c.answers(id).length, asked()];
		await c.call("submit", { id, text: message });
		const ended = await c.until(`${message} ended without a model`, () => (c.state(id)?.busy === false && c.state(id)?.failure?.reason === "no_model" ? c.state(id) : undefined));
		// True on the Mac and on a paired phone: no sign-in, set-up or toolbar named; nothing sent to another model; Continue.
		assert.equal(ended.failure.detail, "stand-in ran in an earlier version of pi² on the Mac, and pi² runs no models itself now. pi² has not sent this to any other model. Choose another model in the conversation's model menu, then press Continue.");
		assert.ok(same(c.model(id), pack), `it still says the pack: ${JSON.stringify(c.model(id))}`);
		assert.equal(c.answers(id).length, before, "nothing answered it");
		assert.equal(asked(), askedBefore, "no request reached the endpoint's model of the same id");
	}
	assert.ok(same(c.agent(builder).model, pack) && same(c.agent(orchestratorId).model, pack), "the agents keep their choice");
	step("a project agent's model that ran on this Mac and is gone is held: a worker's and an orchestrator's message end with no request, to the default or to an endpoint's model of the same id");

	// The same for a model added by hand that pi² cannot set up now (#1751): not passed by for the default for agents.
	await c.setModel(builder, added);
	await c.setModel(orchestratorId, added);
	await c.until("both say the added model", () => same(c.model(idle), added) && same(c.model(orchestrator), added), 60_000);
	const fresh = (await c.call("conversation.create", { agentId: builder })).id as number;
	await c.open(fresh);
	assert.ok(same(c.model(fresh), added), `a new conversation of the agent starts on it: ${JSON.stringify(c.model(fresh))}`);
	for (const [id, message] of [[idle, "a worker's task for the added model"], [orchestrator, "an orchestrator's task for the added model"]] as [number, string][]) {
		const [before, askedBefore] = [c.answers(id).length, asked()];
		await c.call("submit", { id, text: message });
		const ended = await c.until(`${message} ended without a model`, () => (c.state(id)?.busy === false && c.state(id)?.failure?.reason === "no_model" ? c.state(id) : undefined));
		assert.equal(ended.failure.detail, "gpt-held-1751 was added by hand to OpenAI, and pi² cannot set it up from what is saved of it now. pi² has not sent this to any other model. Choose another model from the toolbar, then press Continue.");
		assert.ok(same(c.model(id), added), `it still says the added model: ${JSON.stringify(c.model(id))}`);
		assert.equal(c.answers(id).length, before, "nothing answered it");
		assert.equal(asked(), askedBefore, "no request reached any other model");
	}
	assert.ok(same(c.agent(builder).model, added) && same(c.agent(orchestratorId).model, added), "the agents keep their choice");
	assertStayedOnLoopback("With a project agent's model added by hand to OpenAI held");
	step("a project agent's model added by hand that pi² cannot set up is held: a new conversation starts on it, and a worker's and an orchestrator's message end with no request");

	// Each agent given the endpoint's model on purpose: the next message runs on it.
	await c.setModel(builder, onEndpoint);
	await c.setModel(orchestratorId, onEndpoint);
	assert.equal(await c.answeredBy(idle, "now on the endpoint"), "stand-in");
	assert.equal(await c.answeredBy(orchestrator, "orchestrating on the endpoint"), "stand-in");
	assert.ok(same(c.model(idle), onEndpoint) && same(c.model(orchestrator), onEndpoint));
	step("once an agent is given an endpoint's model on purpose, its conversations run on it");

	// ---- Carry on with…: for that run alone

	const { id: provider } = await c.call("endpoints.save", { name: "Stand-in", baseUrl: standInUrl, api: "openai-completions", models: [{ id: "stand-in" }] });
	await c.until("the stand-in offered", () => c.events.providers.models.some((model: any) => model.provider === provider));
	const standInModel: Ref = { provider, modelId: "stand-in" };
	const waiter = (await c.call("projects.addAgent", { projectId, agent: { name: "Waiter", model: standInModel } })).id as string;
	await c.until("Waiter", () => c.agent(waiter));
	const held = (await c.call("conversation.create", { agentId: waiter })).id as number;
	await c.open(held);
	await c.call("submit", { id: held, text: "carry on here" });
	const wait = await c.until("the run waiting for the limit", () => c.state(held)?.limitWait ?? undefined);
	const defaultBefore = c.events.providers.defaultModel as Ref;
	assert.deepEqual(await c.call("conversation.carryOn", { id: held, since: wait.since, model: text }), { switched: [held] });
	await c.until("the run finished", () => c.state(held)?.busy === false && c.answers(held).length > 0);
	assert.equal(c.answers(held).at(-1)!.model, "demo-text", "the run carried on with the model chosen");
	await c.until("then it says its agent's model again", () => same(c.model(held), standInModel));
	// Its next message goes to its agent's model, whose limit the engine has learned is used up for an hour: it waits
	// for it, without asking (#556), which is how a run on that model is told apart here.
	await c.call("submit", { id: held, text: "after carrying on" });
	const next = await c.until("the next run waiting for the agent's model", () => (c.state(held)?.busy === true ? (c.state(held)?.limitWait ?? undefined) : undefined));
	assert.equal(next.provider, "Stand-in");
	assert.ok(same(c.model(held), standInModel), `its next message runs on its agent's model: ${JSON.stringify(c.model(held))}`);
	assert.equal(requests["after carrying on"], undefined);
	await c.call("abort", { id: held });
	await c.until("stopped", () => c.state(held)?.busy === false);
	assert.deepEqual(c.events.providers.defaultModel, defaultBefore, "the choice is not remembered as the default for agents");
	assert.ok(same(c.agent(waiter).model, standInModel), "nor does it change the agent");
	step("a model chosen with Carry on with… holds for that run, and the next message runs on the agent's model");
	assertStayedOnLoopback("Through both starts");
	step("no engine, at its start or restart, tried to connect off loopback");
} finally {
	c.close();
	await stop(engine);
	standIn.close();
}
