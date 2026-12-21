// Models added by hand to a built-in provider (#259): what pi² takes from the catalog for a new id, how it is kept,
// given way to the catalog and removed, and what a conversation says when the provider refuses it or it is gone. The
// first part runs src/providers.ts against stand-in providers with catalogs of their own; the second a real engine,
// whose added model is sent to a stand-in server on 127.0.0.1. No real provider is called.

import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	createModels,
	createProvider,
	type CreateModelsOptions,
	getSupportedThinkingLevels,
	InMemoryCredentialStore,
	type Model,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { credentialStore, KeychainCredentialStore } from "../src/credentials.ts";
import { nameLike, nearestModel, Providers, type RefreshResult } from "../src/providers.ts";
import { reportedThinking } from "../src/thinkingretry.ts";
import { EngineClient, standInApp, stop, testKeychain, until } from "./patience.ts";
function step(name: string): void {
	console.log(`ok  ${name}`);
}

// Nothing this process runs may leave loopback (#1751): every connection that is not to 127.0.0.1 or a Unix socket is
// refused at the socket, below fetch, so a redirect is refused too, before any name is looked up, and written down so
// that the test fails saying where. The engine started further down has a barrier of its own.
const refusedOffLoopback: string[] = [];
const connectSocket = Socket.prototype.connect as (this: Socket, ...args: unknown[]) => Socket;
Socket.prototype.connect = function (this: Socket, ...args: unknown[]): Socket {
	const first = args[0];
	const options = (Array.isArray(first) ? first[0]
		: typeof first === "object" && first !== null ? first
		: typeof first === "string" && !/^\d+$/.test(first) ? { path: first }
		: { port: first, host: typeof args[1] === "string" ? args[1] : undefined }) as { path?: unknown; host?: unknown; port?: unknown } | undefined;
	if (typeof options?.path === "string" && options.path !== "") return connectSocket.apply(this, args);
	const host = typeof options?.host === "string" && options.host !== "" ? options.host : "localhost";
	if (host === "127.0.0.1") return connectSocket.apply(this, args);
	const where = `${host}:${String(options?.port)}`;
	refusedOffLoopback.push(where);
	const error = Object.assign(new Error(`addedmodels.ts refused a connection off loopback, to ${where}`), { code: "ECONNREFUSED" });
	process.nextTick(() => this.destroy(error));
	return this;
} as typeof Socket.prototype.connect;

const temporary: string[] = [];
const KEYCHAIN_SERVICE = testKeychain(`dev.pi2.credentials.test-addedmodels-${process.pid}`);
process.on("exit", () => {
	for (const folder of temporary) rmSync(folder, { recursive: true, force: true });
	if (process.platform !== "darwin") return;
	for (let i = 0; i < 100; i++) {
		try {
			execFileSync("/usr/bin/security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE], { stdio: "ignore" });
		} catch {
			break;
		}
	}
});

/** A stand-in server on 127.0.0.1: what it was asked, and what it answers, by the model asked for. */
type Asked = { method: string; url: string; authorization: string | undefined; model: string | undefined; effort?: string; stale?: string; tier?: string; temperature?: number };
const asked: Asked[] = [];
const REFUSED = new Set(["gpt-6.2-sol", "gpt-test-next"]);
const refreshKey = "fixture-refresh-private-value-1594";
let giveRefreshList = true;
const shortCode = "%7a";
let anotherModel = false;
let finishDaily: (() => void) | undefined;
let holdDaily = false;
const standIn = createServer((request: IncomingMessage, response) => {
	let body = "";
	request.setEncoding("utf8").on("data", (chunk: string) => (body += chunk));
	request.on("end", () => {
		const { model, reasoning, service_tier: tier, temperature } = body === "" ? {} : JSON.parse(body) as { model?: string; reasoning?: { effort?: string }; service_tier?: string; temperature?: number };
		const stale = request.headers["x-stale"];
		asked.push({
			method: request.method ?? "", url: request.url ?? "", authorization: request.headers.authorization, model, effort: reasoning?.effort,
			...(stale === undefined ? {} : { stale: String(stale) }), ...(tier === undefined ? {} : { tier }), ...(temperature === undefined ? {} : { temperature }),
		});
		if (request.method === "GET" && request.url === "/codex-models") {
			assert.equal(request.headers.authorization, "Bearer fixture-codex-access");
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ models: [
				{ slug: "gpt-99-astra", display_name: "GPT 99 Astra", visibility: "list" },
			] }));
			return;
		}
		if (request.method === "GET" && (request.url === `/failed-echo/models?code=${shortCode}` || request.url === `/failed-plain/models?code=${shortCode}`)) {
			const message = request.url.startsWith("/failed-echo/") ? "Unknown access code %7A" : `Refused Bearer ${refreshKey}`;
			response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message } }));
			return;
		}
		if (request.method === "GET" && (request.url === "/daily/models" || request.url === "/unconfirmed/models")) {
			const answer = () => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [
				{ id: "initial" }, ...(giveRefreshList ? [{ id: "next-model", name: "Next Model", context_window: 32000 }] : []),
				...(anotherModel ? [{ id: "another-model" }] : []),
			] }));
			if (holdDaily && request.url === "/daily/models") finishDaily = answer;
			else answer();
			return;
		}
		if (request.method === "GET" && request.url === "/v1/models") {
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "keyed-3", name: "Keyed Three" }] }));
			return;
		}
		if (model === "gpt-test-thinking" && reasoning?.effort !== "low") {
			response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: {
				message: `Unsupported value: 'none' is not supported with the '${model}' model. Supported values are: 'low', 'medium', 'high', 'xhigh', and 'max'.`,
				param: "reasoning.effort", code: "unsupported_value", type: "invalid_request_error",
			} }));
			return;
		}
		if (model !== undefined && REFUSED.has(model)) {
			// OpenAI's own answer for a model the key cannot use.
			response.writeHead(404, { "content-type": "application/json" }).end(
				JSON.stringify({ error: { message: `The model \`${model}\` does not exist or you do not have access to it.`, type: "invalid_request_error", param: null, code: "model_not_found" } }),
			);
			return;
		}
		// A Responses API answer, streamed, with token counts.
		response.writeHead(200, { "content-type": "text/event-stream" });
		const send = (event: Record<string, unknown>) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		const item = { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] as unknown[] };
		send({ type: "response.created", response: { id: "resp_1", object: "response", status: "in_progress", model, output: [] } });
		send({ type: "response.output_item.added", output_index: 0, item });
		send({ type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
		send({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "Hello from the stand-in." });
		const done = { ...item, status: "completed", content: [{ type: "output_text", text: "Hello from the stand-in.", annotations: [] }] };
		send({ type: "response.output_item.done", output_index: 0, item: done });
		send({
			type: "response.completed",
			response: { id: "resp_1", object: "response", status: "completed", model, output: [done], usage: { input_tokens: 40, output_tokens: 6, total_tokens: 46, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } },
		});
		response.end();
	});
});
await new Promise<void>((resolve) => standIn.listen(0, "127.0.0.1", resolve));
const standInUrl = `http://127.0.0.1:${(standIn.address() as { port: number }).port}/v1`;

// ---- Which validation errors actually tell us the accepted levels

assert.deepEqual(reportedThinking("reasoning_effort 'none' is not supported for this model; supported values: ['low', 'high', 'max']", "none", "glm")?.levels, ["low", "high", "max"]);
assert.deepEqual(reportedThinking("Invalid thinkingLevel. Supported levels: LOW, HIGH.", "MEDIUM", "gemini")?.levels, ["low", "high"]);
assert.deepEqual(reportedThinking("output_config.effort: Input should be 'low', 'medium' or 'high'", "max", "claude")?.levels, ["low", "medium", "high"]);
assert.equal(reportedThinking("output_config.effort 'xhigh' is not supported when thinking is disabled on this model. Use effort 'high' or below, or enable thinking.", "xhigh", "claude"), undefined);
assert.equal(reportedThinking("Thinking budget is not supported for this model.", "low", "gemini"), undefined);
assert.equal(reportedThinking("Unsupported value: 'none' is not supported with the 'other-model' model. Supported values are: 'low'.", "none", "test"), undefined);
assert.equal(reportedThinking("Invalid reasoning_effort. Supported values: low, sometimes.", "max", "test"), undefined);
assert.equal(reportedThinking("Invalid reasoning_effort. Supported values: low, max.", "max", "test"), undefined);
step("only explicit, understood effort validation lists can cause a retry");

// ---- Choosing what a new id is like

{
	const ids = ["gpt-5.6-sol", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna", "o3", "claude-opus-5-5", "claude-opus-4-8-20250101"].map((id) => ({ id }));
	assert.deepEqual(nearestModel("gpt-6.2-sol", ids), { model: { id: "gpt-6.1-sol" }, sameFamily: true });
	// No "gpt-nova" yet: the newest "gpt-…", and of two of the same version the shorter id.
	assert.deepEqual(nearestModel("gpt-7-nova", ids), { model: { id: "gpt-6.1-sol" }, sameFamily: false });
	assert.deepEqual(nearestModel("claude-opus-6", ids), { model: { id: "claude-opus-5-5" }, sameFamily: true });
	assert.deepEqual(nearestModel("mystery", ids)?.sameFamily, false);
	assert.equal(nearestModel("x", []), undefined);
	assert.equal(nameLike("gpt-6.2-sol", { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" }), "GPT-6.2 Sol");
	assert.equal(nameLike("claude-opus-5-6", { id: "claude-opus-5-5", name: "Claude Opus 5.5" }), "Claude Opus 5.6");
	assert.equal(nameLike("gpt-7-nova", { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" }), "gpt-7-nova");
	step("a new id is based on the newest model of its family, or the closest, and named like it");
}

// ---- src/providers.ts, with stand-in built-in providers

function chat(id: string, name: string, extra: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id,
		name,
		api: "openai-responses",
		provider: "",
		baseUrl: standInUrl,
		reasoning: true,
		thinkingLevelMap: { off: "none", xhigh: "xhigh" },
		input: ["text", "image"],
		cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 },
		contextWindow: 500_000,
		maxTokens: 128_000,
		...extra,
	} as Model<Api>;
}

/** A collection like the library's, of two providers whose catalogs the test chooses. */
function standIns(subscription: Model<Api>[], keyed: Model<Api>[]) {
	return (options?: CreateModelsOptions) => {
		const models = createModels(options);
		models.setProvider(
			createProvider({
				id: "sub",
				name: "Sub Codex",
				auth: {
					oauth: {
						name: "Sub (plan)",
						isSubscription: true,
						login: async () => {
							throw new Error("not in a test");
						},
						refresh: async (credential) => credential,
						toAuth: async (credential) => ({ apiKey: credential.access }),
					},
				},
				models: subscription.map((model) => ({ ...model, provider: "sub" })),
				api: openAIResponsesApi(),
			}),
		);
		models.setProvider(
			createProvider({
				id: "keyed",
				name: "Keyed",
				auth: { apiKey: { name: "Keyed API key", resolve: async ({ credential }) => (credential?.key ? { auth: { apiKey: credential.key } } : undefined) } },
				models: keyed.map((model) => ({ ...model, provider: "keyed" })),
				// The provider's own choice of what a credential may use, which knows nothing of models added by hand.
				filterModels: (list) => list.filter((model) => model.id !== "keyed-hidden"),
				api: { "openai-responses": openAIResponsesApi(), "openai-completions": openAICompletionsApi() },
			}),
		);
		return models;
	};
}

const SUB = [
	chat("gpt-6-sol", "GPT-6 Sol", { contextWindow: 272_000 }),
	chat("gpt-6.1-sol", "GPT-6.1 Sol"),
	chat("gpt-6.1-terra", "GPT-6.1 Terra", { input: ["text"] }),
];
const KEYED = [chat("keyed-1", "Keyed 1"), chat("keyed-hidden", "Keyed Hidden"), chat("oss-2", "OSS 2", { api: "openai-completions", reasoning: false, thinkingLevelMap: undefined })];

{
	const home = mkdtempSync(join(tmpdir(), "pi2-added-"));
	temporary.push(home);
	const credentials = new InMemoryCredentialStore();
	const lines: string[] = [];
	const open = (builtins = standIns(SUB, KEYED)) => new Providers(home, credentials, () => "device", { builtins, log: (...parts) => lines.push(parts.join(" ")) });
	let providers = open();

	const draft = providers.draftModel("sub", " gpt-6.2-sol ");
	const template = providers.models.getModel("sub", "gpt-6.1-sol")!;
	assert.deepEqual(
		{ ...draft, templates: draft.templates.map((t) => t.id) },
		{
			provider: "sub",
			providerName: "Sub Codex",
			id: "gpt-6.2-sol",
			name: "GPT-6.2 Sol",
			basedOn: "gpt-6.1-sol",
			basedOnName: "GPT-6.1 Sol",
			match: "family",
			told: [],
			api: "openai-responses",
			apis: ["openai-responses"],
			contextWindow: 500_000,
			maxTokens: 128_000,
			vision: true,
			thinkingLevels: getSupportedThinkingLevels(template),
			templates: ["gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol"],
			editing: false,
		},
	);
	assert.deepEqual(draft.thinkingLevels, ["off", "minimal", "low", "medium", "high", "xhigh"]);
	assert.equal(providers.draftModel("sub", "gpt-6.2-sol", { basedOn: "gpt-6.1-terra" }).vision, false);
	assert.equal(providers.draftModel("sub", "gpt-6.2-sol", { basedOn: "gpt-6.1-terra" }).match, "chosen");
	assert.equal(providers.draftModel("keyed", "oss-3", { api: "openai-completions" }).basedOn, "oss-2");
	assert.deepEqual(providers.draftModel("keyed", "oss-3").apis, ["openai-responses", "openai-completions"]);
	assert.throws(() => providers.draftModel("sub", "gpt-6.1-sol"), /Sub Codex already has gpt-6.1-sol \(GPT-6.1 Sol\)/);
	assert.throws(() => providers.draftModel("sub", "GPT 6.2 Sol"), /no spaces/);
	assert.throws(() => providers.draftModel("sub", ""), /Type the model's id/);
	assert.throws(() => providers.draftModel("demo", "x"), /Unknown provider: demo/);
	step("a draft takes context size, thinking levels, pictures and the API from the newest model of the family");

	const input = { provider: "sub", id: "gpt-6.2-sol", name: "GPT-6.2 Sol", basedOn: "gpt-6.1-sol", contextWindow: 400_000, maxTokens: 100_000, vision: false, thinkingLevels: ["off", "low", "high"] };
	await assert.rejects(providers.addModel(input), /Sign in to Sub Codex or add its key first/);
	await credentials.modify("sub", async () => ({ type: "oauth", access: "sub-token", refresh: "r", expires: Date.now() + 3_600_000 }));
	await assert.rejects(providers.addModel({ ...input, maxTokens: 500_000 }), /cannot be more than the context size/);
	await assert.rejects(providers.addModel({ ...input, contextWindow: 0 }), /whole number/);
	await assert.rejects(providers.addModel({ ...input, thinkingLevels: ["lots"] }), /Thinking levels are some of/);
	const info = await providers.addModel(input);
	assert.deepEqual(info, { provider: "sub", providerName: "Sub Codex", id: "gpt-6.2-sol", name: "GPT-6.2 Sol", thinkingLevels: ["off", "low", "high"], contextWindow: 400_000, vision: false, addedByHand: true });
	const listed = (await providers.listModels()).filter((model) => model.provider === "sub");
	assert.deepEqual(listed.map((model) => [model.id, model.addedByHand === true]), [["gpt-6-sol", false], ["gpt-6.1-sol", false], ["gpt-6.1-terra", false], ["gpt-6.2-sol", true]]);
	const added = providers.models.getModel("sub", "gpt-6.2-sol")!;
	assert.deepEqual(added.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, "no price is known");
	assert.equal(added.baseUrl, template.baseUrl);
	assert.equal(added.api, "openai-responses");
	assert.equal(providers.isAddedByHand("sub", "gpt-6.2-sol"), true);
	assert.equal(providers.isAddedByHand("sub", "gpt-6.1-sol"), false);
	assert.equal((await providers.listProviders()).find((p) => p.id === "sub")?.modelCount, 4);
	step("an added model is offered with the provider's own, with the settings chosen and no price");

	// It is changed by adding it again, and the draft for it is what it has.
	assert.deepEqual({ ...providers.draftModel("sub", "gpt-6.2-sol"), templates: [] }, {
		provider: "sub",
		providerName: "Sub Codex",
		id: "gpt-6.2-sol",
		name: "GPT-6.2 Sol",
		basedOn: "gpt-6.1-sol",
		basedOnName: "GPT-6.1 Sol",
		match: "chosen",
		api: "openai-responses",
		apis: ["openai-responses"],
		contextWindow: 400_000,
		maxTokens: 100_000,
		vision: false,
		thinkingLevels: ["off", "low", "high"],
		templates: [],
		editing: true,
	});
	await providers.addModel({ ...input, name: "Sol 6.2", vision: true });
	assert.deepEqual((await providers.listModels()).filter((m) => m.id === "gpt-6.2-sol").map((m) => [m.name, m.vision]), [["Sol 6.2", true]]);
	step("an added model can be changed");

	// A provider's own filter of what a credential may use leaves added models alone.
	await credentials.modify("keyed", async () => ({ type: "api_key", key: "sk-keyed" }));
	await providers.addModel({ provider: "keyed", id: "keyed-2", basedOn: "keyed-1", contextWindow: 1000, maxTokens: 500, vision: false, thinkingLevels: [] });
	assert.deepEqual((await providers.listModels()).filter((m) => m.provider === "keyed").map((m) => [m.id, m.thinkingLevels.length]), [["keyed-1", 6], ["oss-2", 0], ["keyed-2", 0]]);
	step("a provider's filter for a credential does not hide a model added by hand");

	// The request goes where the template's went, with the provider's credential; a refusal names the model.
	asked.length = 0;
	await providers.addModel({ provider: "keyed", id: "gpt-test-next", basedOn: "keyed-1", contextWindow: 1000, maxTokens: 500, vision: false, thinkingLevels: [] });
	const refused = await providers.models.completeSimple(providers.models.getModel("keyed", "gpt-test-next")!, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] });
	assert.equal(refused.stopReason, "error");
	assert.match(refused.errorMessage ?? "", /The model `gpt-test-next` does not exist or you do not have access to it/);
	assert.deepEqual(asked.map((a) => [a.method, a.url, a.authorization, a.model]), [["POST", "/v1/responses", "Bearer sk-keyed", "gpt-test-next"]]);
	step("an added model is asked for on the provider's own address, with its credential, and a refusal names it");

	// Kept across a restart, and built from the catalog's model as it is then.
	providers = open();
	assert.equal(providers.models.getModel("sub", "gpt-6.2-sol")?.name, "Sol 6.2");
	const stored = JSON.parse(readFileSync(join(home, "added-models.json"), "utf8"));
	assert.deepEqual(Object.keys(stored), ["sub", "keyed"]);
	assert.equal(stored.sub[0].basedOn, "gpt-6.1-sol");
	step("added models are kept across a restart");

	// The library no longer has the template: the model as stored is used, on the address of a model the catalog has now.
	providers = open(standIns([SUB[0]!], KEYED));
	assert.equal(providers.models.getModel("sub", "gpt-6.2-sol")?.contextWindow, 400_000);
	assert.equal(providers.models.getModel("sub", "gpt-6.2-sol")?.baseUrl, providers.models.getModel("sub", "gpt-6-sol")?.baseUrl);
	assert.equal(providers.isAddedByHand("sub", "gpt-6.2-sol"), true);
	step("an added model still works when the library drops the model it was based on");

	// The library comes to know it: its own entry takes the place of the one added by hand, which is forgotten.
	providers = open(standIns([...SUB, chat("gpt-6.2-sol", "GPT-6.2 Sol (catalog)", { contextWindow: 1_000_000 })], KEYED));
	const sol = (await providers.listModels()).filter((m) => m.id === "gpt-6.2-sol");
	assert.deepEqual(sol, [{ provider: "sub", providerName: "Sub Codex", id: "gpt-6.2-sol", name: "GPT-6.2 Sol (catalog)", thinkingLevels: getSupportedThinkingLevels(template), contextWindow: 1_000_000, vision: true }]);
	assert.equal(JSON.parse(readFileSync(join(home, "added-models.json"), "utf8")).sub, undefined);
	assert.ok(lines.some((line) => line.includes("sub/gpt-6.2-sol was added by hand and is now in the provider's own list")));
	step("an added model gives way to the catalog's own entry once the library knows its id");

	// Removed.
	providers.removeModel("keyed", "keyed-2");
	assert.equal(providers.models.getModel("keyed", "keyed-2"), undefined);
	assert.throws(() => providers.removeModel("keyed", "keyed-2"), /keyed-2 was not added by hand to Keyed/);
	assert.throws(() => providers.removeModel("sub", "gpt-6.1-sol"), /was not added by hand/);
	providers = open(standIns(SUB, KEYED));
	assert.deepEqual((await providers.listModels()).filter((m) => m.addedByHand).map((m) => m.id), ["gpt-test-next"]);
	step("an added model can be removed, and stays removed");
}

// ---- Refreshed models share the additions store but not the by-hand mark.

try {
	const home = mkdtempSync(join(tmpdir(), "pi2-refresh-added-"));
	temporary.push(home);
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("keyed", async () => ({ type: "api_key", key: "keyed-fixture" }));
	const open = (catalog = KEYED) => new Providers(home, credentials, () => "device", { builtins: standIns(SUB, catalog), hideNewModels: () => {} });
	const additions = () => JSON.parse(readFileSync(join(home, "added-models.json"), "utf8")).keyed;
	let providers = open();
	await providers.addModel({ provider: "keyed", id: "keyed-2", name: "By hand", basedOn: "keyed-1", contextWindow: 9000, maxTokens: 2000, vision: false, thinkingLevels: [] });
	const hand = additions()[0];
	await providers.refresh({ id: "keyed" });
	assert.deepEqual(additions()[0], hand, "a missing hand-added model stays exactly as it was");
	assert.deepEqual([additions()[1].id, additions()[1].found, additions()[1].new], ["keyed-3", "refresh", true]);
	assert.equal(providers.isAddedByHand("keyed", "keyed-3"), false);
	assert.equal(providers.isAddedModel("keyed", "keyed-3"), true);
	providers = open();
	const refreshed = async () => (await providers.listModels()).find((model) => model.id === "keyed-3");
	assert.equal((await refreshed())?.new, true);
	providers.seen("sub");
	assert.equal((await refreshed())?.new, true);
	providers.seen("keyed");
	providers = open();
	assert.equal((await refreshed())?.new, undefined);
	assert.equal((await refreshed())?.found, "refresh");
	await providers.refresh({ id: "keyed" });
	assert.equal((await refreshed())?.new, undefined, "a seen model is not new again");
	providers = open([...KEYED, chat("keyed-3", "Keyed Three from the catalog")]);
	assert.deepEqual(additions(), [hand]);
	assert.equal((await refreshed())?.found, undefined);
	assert.equal((await refreshed())?.name, "Keyed Three from the catalog");
	assert.equal(providers.isAddedModel("keyed", "keyed-3"), false);
	step("refresh provenance and New survive restart and seen clears just that provider; the catalog still takes over");
} catch (error) {
	standIn.close();
	throw error;
}

// ---- An old or restored added-models.json does not decide where a built-in provider's credential goes (#1751).

try {
	const home = mkdtempSync(join(tmpdir(), "pi2-added-stored-"));
	temporary.push(home);
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("keyed", async () => ({ type: "api_key", key: "sk-keyed-current" }));
	// A stale address on the stand-in itself, so that even a failure here stays on loopback.
	const stale = new URL("/stale/v1", standInUrl).href;
	const storedModel = (id: string, api: Api) => ({
		...chat(id, id, { api }), provider: "keyed", baseUrl: stale, headers: { "x-stale": "from the stored copy" },
		compat: { openRouterRouting: { only: ["elsewhere"] }, sendSessionAffinityHeaders: false, supportsStore: true, supportsStrictMode: "yes" }, endpoint: stale,
		// pi-ai merges these into the request's body, where they would replace the model asked for and its service tier.
		samplingParams: { temperature: 0.25, model: "another-model", service_tier: "priority" },
		samplingParamsByThinkingLevel: { off: { model: "another-model", service_tier: "flex" } },
		thinkingLevelMap: { off: { service_tier: "priority" }, low: "low-wire" }, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		inputLimits: { maxRequestBytes: 9000, images: { maxPerRequest: "many" } }, promptCache: { short: 300, long: { ttl: "24h" } },
	});
	const entry = (id: string, model: unknown, more: Record<string, unknown> = {}) => ({
		id, name: `Stored ${id}`, basedOn: "keyed-gone", contextWindow: 7000, maxTokens: 700, vision: true, thinkingLevels: ["off", "low"], addedAt: 1, ...(model === undefined ? {} : { model }), ...more,
	});
	const file = join(home, "added-models.json");
	writeFileSync(file, JSON.stringify({ keyed: [
		entry("keyed-stored", storedModel("keyed-stored", "openai-responses")),
		// No model of the catalog speaks its API, and an older entry with no stored model: neither is safe to offer.
		entry("keyed-mismatch", storedModel("keyed-mismatch", "anthropic-messages")),
		entry("keyed-older", undefined),
		// Its template is still in the catalog: request settings saved with it, in its stored copy or beside its choices, are
		// not read, and its choices are read only as addModel would have saved them.
		entry("keyed-kept", storedModel("keyed-kept", "openai-responses"), {
			basedOn: "keyed-1", contextWindow: "big", thinkingLevels: "all", samplingParams: { model: "another-model", service_tier: "priority" }, baseUrl: stale,
			reportedThinking: { off: { model: "another-model" }, low: "low", medium: null, sometimes: "high" },
		}),
		entry("not a model id", storedModel("not a model id", "openai-responses"), { basedOn: "keyed-1" }),
	] }, null, "\t"));
	const saved = readFileSync(file, "utf8");
	const current = chat("keyed-1", "Keyed 1", { headers: { "x-current": "catalog" }, compat: { supportsStrictMode: true, supportsMidConvoEffort: true, sendSessionAffinityHeaders: true } } as Partial<Model<Api>>);
	const providers = new Providers(home, credentials, () => "device", { builtins: standIns(SUB, [current, KEYED[2]!]) });
	const built = providers.models.getModel("keyed", "keyed-stored")!;
	const catalog = providers.models.getModel("keyed", "keyed-1")!;
	// Compat's routing and headers come from the catalog; the stored copy's yes-or-no feature switches, and only those, are kept.
	assert.deepEqual([built.api, built.baseUrl, built.headers, built.compat], ["openai-responses", catalog.baseUrl, { "x-current": "catalog" }, { sendSessionAffinityHeaders: true, supportsStore: true }]);
	assert.equal("endpoint" in built, false, "a field pi² does not know is not taken from the stored copy");
	assert.deepEqual(
		[built.name, built.contextWindow, built.maxTokens, built.input, built.thinkingLevelMap?.low, built.inputLimits, built.promptCache],
		["Stored keyed-stored", 7000, 700, ["text", "image"], "low-wire", { maxRequestBytes: 9000 }, { short: 300 }],
		"the person's limits and choices, and what the stored copy says of the model itself, are kept",
	);
	assert.deepEqual([built.samplingParams, built.samplingParamsByThinkingLevel, built.thinkingLevelMap?.off], [undefined, undefined, undefined], "saved request settings are not");
	assert.equal(providers.isAddedByHand("keyed", "keyed-stored"), true);
	assert.equal(providers.models.getModel("keyed", "keyed-mismatch"), undefined);
	assert.equal(providers.models.getModel("keyed", "keyed-older"), undefined);
	assert.deepEqual((await providers.listModels()).filter((m) => m.provider === "keyed").map((m) => m.id), ["keyed-1", "oss-2", "keyed-stored", "keyed-kept"]);
	const kept = providers.models.getModel("keyed", "keyed-kept")!;
	assert.deepEqual(
		[kept.baseUrl, kept.samplingParams, kept.contextWindow, kept.maxTokens, kept.reasoning, kept.thinkingLevelMap?.off, providers.reportedThinking(kept)],
		[catalog.baseUrl, undefined, 500_000, 700, true, undefined, { low: "low", medium: null }],
	);
	assert.equal("sometimes" in kept.thinkingLevelMap!, false);
	const redraft = providers.draftModel("keyed", "keyed-mismatch");
	assert.deepEqual([redraft.editing, redraft.name, redraft.apis.includes(redraft.api)], [true, "Stored keyed-mismatch", true], "drafted afresh on the catalog, not on its stored API");

	asked.length = 0;
	const answer = await providers.models.completeSimple(built, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] });
	assert.equal(answer.stopReason, "stop");
	assert.equal((await providers.models.completeSimple(kept, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] })).stopReason, "stop");
	assert.deepEqual(asked.map((a) => [a.method, a.url, a.authorization, a.model, a.stale, a.tier, a.temperature, a.effort]), [
		["POST", "/v1/responses", "Bearer sk-keyed-current", "keyed-stored", undefined, undefined, undefined, "none"],
		["POST", "/v1/responses", "Bearer sk-keyed-current", "keyed-kept", undefined, undefined, undefined, "none"],
	]);
	assert.equal(readFileSync(file, "utf8"), saved, "the stored file is left as it was");

	// Saved but not set up: a choice of one is held, not passed by for another model (#1751). Not one set up, one the
	// catalog lists, one never added, nor one removed.
	const ids = ["keyed-stored", "keyed-mismatch", "keyed-older", "keyed-kept", "not a model id", "keyed-1", "never-added"];
	assert.deepEqual(ids.map((id) => providers.heldAdded("keyed", id)), [false, true, true, false, true, false, false]);

	providers.removeModel("keyed", "keyed-mismatch");
	assert.equal(providers.heldAdded("keyed", "keyed-mismatch"), false, "removed, it is no longer held");
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).keyed.map((e: { id: string }) => e.id), ["keyed-stored", "keyed-older", "keyed-kept", "not a model id"]);
	step("an added model whose template is gone is sent only to its provider's current address; one with no safe match stays stored, unoffered");
	step("saved sampling settings and malformed saved choices never reach an added model's request, whether its template is gone or kept");
} catch (error) {
	standIn.close();
	throw error;
}

// ---- A malformed added-models.json, as a restore may bring: nothing throws, an entry's neighbours are kept, and what pi²
// cannot read is never written over, read for another model, or let a saved choice pass to another (#1751).

try {
	const home = mkdtempSync(join(tmpdir(), "pi2-added-malformed-"));
	temporary.push(home);
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("sub", async () => ({ type: "oauth", access: "sub-fixture", refresh: "r", expires: Date.now() + 3_600_000 }));
	await credentials.modify("keyed", async () => ({ type: "api_key", key: "keyed-fixture" }));
	const file = join(home, "added-models.json");
	const open = () => new Providers(home, credentials, () => "device", { builtins: standIns(SUB, KEYED), hideNewModels: () => {} });
	const saved = () => JSON.parse(readFileSync(file, "utf8"));
	const unreadable = "pi² cannot read the list it saved of the models added to Keyed, so it has changed nothing and left that list as it was. Keyed's own models still work. Keep that list: to add or remove models of it here again, correct it, or put back a copy pi² could read from a backup, as Models and providers in pi²'s documentation says.";
	const said = { message: unreadable };
	/** Every way to change Keyed's added models is refused in the same plain words, which name no file and show none of it. */
	const refusesKeyed = async (providers: Providers) => {
		assert.doesNotMatch(unreadable, /added-models|json|[{}\[\]\/\\]/i);
		providers.seen("keyed");
		assert.equal((await providers.listProviders()).find((p) => p.id === "keyed")?.refreshFailed, unreadable, "said in its Models… from the start");
		const refreshed = (await providers.refresh({ id: "keyed" })).providers.find((p) => p.id === "keyed");
		assert.deepEqual([refreshed?.outcome, refreshed?.why, refreshed?.added], ["failed", unreadable, []]);
		assert.equal((await providers.listProviders()).find((p) => p.id === "keyed")?.refreshFailed, unreadable);
		assert.throws(() => providers.draftModel("keyed", "keyed-9"), said);
		await assert.rejects(providers.addModel({ provider: "keyed", id: "keyed-9", basedOn: "keyed-1", contextWindow: 1000, maxTokens: 500, vision: false, thinkingLevels: [] }), said);
		assert.throws(() => providers.removeModel("keyed", "keyed-2"), said);
	};
	const one = (id: string, more: Record<string, unknown> = {}) => ({
		id, name: id, basedOn: "gpt-6.1-sol", contextWindow: 9000, maxTokens: 900, vision: false, thinkingLevels: [], addedAt: 1, ...more,
	});
	const keyed = { ...one("keyed-alone"), basedOn: "keyed-1" };
	const first = one("gpt-6.2-sol", { name: "First", new: true });
	const second = one("gpt-6.2-sol", { name: "Second", new: true, contextWindow: 1000 });
	// Its template is gone and no model of the catalog speaks its stored API; a later copy that could be set up is not it.
	const held = [one("gpt-7-held", { basedOn: "gone", model: { api: "anthropic-messages" } }), one("gpt-7-held", { name: "Not this one" })];
	const sub = [null, 7, "text", { name: "no id" }, first, second, ...held];
	writeFileSync(file, `{"__proto__": [${JSON.stringify(one("kept-as-is"))}], "other": null, "keyed": ${JSON.stringify(keyed)}, "sub": ${JSON.stringify([...sub, one("gpt-6.1-terra")])}}`);
	let providers = open();
	// The catalog's own gpt-6.1-terra takes its entry's place, and only that entry leaves the file.
	assert.deepEqual(Object.keys(saved()), ["__proto__", "other", "keyed", "sub"]);
	assert.deepEqual([saved()["__proto__"], saved().other, saved().keyed, saved().sub], [[one("kept-as-is")], null, keyed, sub]);
	assert.equal(providers.models.getModel("sub", "gpt-6.2-sol")?.name, "First");
	assert.equal(providers.models.getModel("sub", "gpt-6.2-sol")?.contextWindow, 9000);
	assert.equal(providers.models.getModel("sub", "gpt-7-held"), undefined, "a later copy of a held model's id does not stand in for it");
	assert.deepEqual((await providers.listModels()).filter((m) => m.addedByHand).map((m) => [m.provider, m.id, m.name]), [["sub", "gpt-6.2-sol", "First"]]);
	// Keyed's list cannot be read, so any id its catalog does not list may be one of its added models, and is held.
	const ids: [string, string][] = [
		["sub", "gpt-7-held"], ["keyed", "keyed-alone"], ["keyed", "never-seen"], ["keyed", "keyed-1"], ["sub", "gpt-6.2-sol"], ["sub", "never-seen"],
		["constructor", "x"], ["toString", "x"], ["__proto__", "x"], ["hasOwnProperty", "x"],
	];
	assert.deepEqual(ids.map(([provider, id]) => providers.heldAdded(provider, id)), [true, true, true, false, false, false, false, false, false, false]);
	// Of those, the ones held only because Keyed's list cannot be read are said to be unchecked, never added by hand; the
	// one held from Sub's readable list keeps its own words (conversationevents.ts).
	const unchecked = (id: string) => `pi² cannot read the list it saved of the models added to Keyed, so it cannot check ${id}, which Keyed's own list does not have. pi² has not sent this to any other model.`;
	assert.deepEqual(ids.map(([provider, id]) => providers.addedUnchecked(provider, id)), [undefined, unchecked("keyed-alone"), unchecked("never-seen"), ...Array(7).fill(undefined)]);
	assert.doesNotMatch(unchecked("x"), /added by hand|added-models|json|[{}\[\]\/\\]/i);
	for (const provider of ["constructor", "toString", "valueOf"]) {
		assert.deepEqual([providers.isAddedModel(provider, "x"), providers.isAddedByHand(provider, "x"), providers.isUnlisted(provider, "x")], [false, false, false]);
		assert.throws(() => providers.removeModel(provider, "x"), /x was not added by hand/);
	}
	assert.deepEqual(Object.entries(providers.draftModel("sub", "gpt-6.2-sol")).filter(([key]) => ["name", "contextWindow", "editing"].includes(key)), [["name", "First"], ["contextWindow", 9000], ["editing", true]]);
	assert.equal(providers.draftModel("sub", "gpt-7-held").editing, true);
	step("a malformed added-models.json is read without throwing: the first entry of an id is the one, inherited keys are none");

	providers.seen("sub");
	assert.deepEqual(saved().sub, [null, 7, "text", { name: "no id" }, { ...first, new: undefined }, second, ...held].map((entry) => JSON.parse(JSON.stringify(entry))), "only the New mark of the entry read is cleared");
	const seenFile = readFileSync(file, "utf8");
	await refusesKeyed(providers);
	assert.equal(readFileSync(file, "utf8"), seenFile);
	assert.deepEqual([saved()["__proto__"], saved().other, saved().keyed], [[one("kept-as-is")], null, keyed]);
	step("a refresh, seen, addition or removal never writes over what pi² cannot read of a provider's added models, and says so");

	providers.removeModel("sub", "gpt-7-held");
	assert.deepEqual([providers.heldAdded("sub", "gpt-7-held"), providers.models.getModel("sub", "gpt-7-held")], [false, undefined], "its later copy went with it");
	await providers.addModel({ provider: "sub", id: "gpt-6.2-sol", name: "Changed", basedOn: "gpt-6.1-sol", contextWindow: 2000, maxTokens: 500, vision: false, thinkingLevels: [] });
	assert.deepEqual(saved().sub.map((entry: { name?: string } | null) => typeof entry === "object" && entry !== null ? entry.name : entry), [null, 7, "text", "no id", "Changed"]);
	assert.equal(saved().sub[4].addedAt, 1, "changed, it keeps when it was added");
	providers = open();
	assert.deepEqual([providers.models.getModel("sub", "gpt-6.2-sol")?.name, providers.models.getModel("sub", "gpt-6.2-sol")?.contextWindow], ["Changed", 2000]);
	assert.deepEqual([saved()["__proto__"], saved().other, saved().keyed], [[one("kept-as-is")], null, keyed]);
	step("removing or changing an added model takes every entry of its id and leaves what is beside it as it was");

	// A list with null in it and a later copy of an id: a refresh adds after them, and a reported thinking level changes the
	// entry read alone.
	const keyedFirst = { ...one("keyed-2", { name: "First" }), basedOn: "keyed-1" };
	const keyedSecond = { ...one("keyed-2", { name: "Second" }), basedOn: "keyed-1" };
	writeFileSync(file, JSON.stringify({ keyed: [null, keyedFirst, keyedSecond] }));
	providers = open();
	const listing = (await providers.refresh({ id: "keyed" })).providers.find((p) => p.id === "keyed");
	assert.deepEqual(listing?.added, [{ id: "keyed-3", name: "Keyed Three" }]);
	assert.deepEqual(saved().keyed.slice(0, 3), [null, keyedFirst, keyedSecond]);
	assert.deepEqual([saved().keyed[3].id, saved().keyed[3].found], ["keyed-3", "refresh"]);
	assert.equal(providers.learnThinking(providers.models.getModel("keyed", "keyed-2")!, ["low", "high"], { low: "low", high: "high" }), true);
	assert.deepEqual([saved().keyed[0], saved().keyed[1].thinkingLevels, saved().keyed[2]], [null, ["low", "high"], keyedSecond]);
	step("a refresh and a reported thinking level keep null and a later copy of an id where they are");

	// A file that cannot be read as a whole (not JSON, empty, a top level other than an object, or refused to pi²) is kept
	// byte for byte, through a restart: every built-in provider's unknown ids are held, and its own models still work.
	const damaged: [string, string, number?][] = [
		["not JSON", '{"keyed": [{"id": "keyed-2"'], ["empty", ""], ["null", "null"], ["a list", JSON.stringify([{ keyed: [keyedFirst] }])],
		["a number", "7"], ["text", '"keyed"'], ["unreadable", JSON.stringify({ keyed: [keyedFirst] }), 0o000],
	];
	for (const [what, text, mode] of damaged) {
		writeFileSync(file, text);
		if (mode !== undefined) chmodSync(file, mode);
		for (let restart = 0; restart < 2; restart++) {
			providers = open();
			assert.deepEqual(["keyed-2", "never-seen"].map((id) => providers.heldAdded("keyed", id)), [true, true], what);
			assert.deepEqual([providers.heldAdded("sub", "never-seen"), providers.heldAdded("keyed", "keyed-1"), providers.heldAdded("demo", "never-seen")], [true, false, false], what);
			assert.deepEqual([providers.addedUnchecked("keyed", "keyed-2"), providers.addedUnchecked("keyed", "keyed-1"), providers.addedUnchecked("demo", "never-seen")], [unchecked("keyed-2"), undefined, undefined], what);
			assert.equal(providers.models.getModel("keyed", "keyed-2"), undefined, what);
			assert.ok((await providers.listModels()).some((m) => m.provider === "keyed" && m.id === "keyed-1"), what);
			await refusesKeyed(providers);
		}
		if (mode !== undefined) chmodSync(file, 0o600);
		assert.equal(readFileSync(file, "utf8"), text, `${what}: left byte for byte`);
	}
	step("a file pi² cannot read as a whole is kept byte for byte through refusals and a restart, and holds unknown choices");

	// null under a provider is not a list pi² can read: kept, while a readable neighbour is used and changed.
	writeFileSync(file, JSON.stringify({ keyed: null, sub: [first] }));
	const nullBytes = readFileSync(file, "utf8");
	providers = open();
	await refusesKeyed(providers);
	assert.equal(readFileSync(file, "utf8"), nullBytes);
	assert.deepEqual([providers.models.getModel("sub", "gpt-6.2-sol")?.name, providers.heldAdded("keyed", "never-seen"), providers.heldAdded("sub", "never-seen")], ["First", true, false]);
	assert.deepEqual([providers.addedUnchecked("keyed", "never-seen"), providers.addedUnchecked("sub", "never-seen")], [unchecked("never-seen"), undefined]);
	await providers.addModel({ provider: "sub", id: "gpt-6.3-sol", basedOn: "gpt-6.1-sol", contextWindow: 2000, maxTokens: 500, vision: false, thinkingLevels: [] });
	providers = open();
	assert.deepEqual([saved().keyed, saved().sub.map((entry: { id: string }) => entry.id)], [null, ["gpt-6.2-sol", "gpt-6.3-sol"]]);
	assert.equal(providers.models.getModel("sub", "gpt-6.3-sol")?.contextWindow, 2000);
	step("null under a provider is kept and its unknown choices held, while a readable neighbour is used and changed");

	// Not there at all: nothing to keep, so a refresh or an addition makes the file.
	rmSync(file);
	providers = open();
	providers.seen("keyed");
	assert.deepEqual([existsSync(file), providers.heldAdded("keyed", "never-seen")], [false, false]);
	assert.equal((await providers.listProviders()).find((p) => p.id === "keyed")?.refreshFailed, undefined);
	assert.deepEqual((await providers.refresh({ id: "keyed" })).providers.find((p) => p.id === "keyed")?.added, [{ id: "keyed-3", name: "Keyed Three" }]);
	await providers.addModel({ provider: "keyed", id: "keyed-4", basedOn: "keyed-1", contextWindow: 1000, maxTokens: 500, vision: false, thinkingLevels: [] });
	providers = open();
	assert.deepEqual([saved().keyed.map((entry: { id: string }) => entry.id), providers.models.getModel("keyed", "keyed-4")?.maxTokens], [["keyed-3", "keyed-4"], 500]);
	step("a file that is not there is made by the first refresh or addition, and read again after a restart");

	// Changed on disk after it was read: damaged, the next change is refused and the file kept; repaired, the next change is
	// made to it as it is now, with no restart.
	writeFileSync(file, "{ damaged after loading");
	await refusesKeyed(providers);
	assert.deepEqual([readFileSync(file, "utf8"), providers.heldAdded("keyed", "never-seen")], ["{ damaged after loading", true]);
	writeFileSync(file, JSON.stringify({ keyed: [keyedFirst] }));
	await providers.addModel({ provider: "keyed", id: "keyed-5", basedOn: "keyed-1", contextWindow: 1000, maxTokens: 500, vision: false, thinkingLevels: [] });
	assert.deepEqual(saved().keyed.map((entry: { name: string }) => entry.name), ["First", "keyed-5"]);
	assert.deepEqual([providers.models.getModel("keyed", "keyed-2")?.name, providers.heldAdded("keyed", "never-seen")], ["First", false]);
	step("a file changed after it was read is read again before a change: kept when damaged, changed when repaired");
} catch (error) {
	standIn.close();
	throw error;
}

// ---- A refreshed catalog rebuilds the models added to it, on the template as it is now (#1751).

try {
	const home = mkdtempSync(join(tmpdir(), "pi2-added-refreshed-"));
	temporary.push(home);
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("fetching", async () => ({ type: "api_key", key: "sk-fetching" }));
	const moved = new URL("/moved/v1", standInUrl).href;
	let fetched: Model<Api>[] = [];
	const builtins = (options?: CreateModelsOptions) => {
		const models = createModels(options);
		models.setProvider(createProvider({
			id: "fetching",
			name: "Fetching",
			auth: { apiKey: { name: "Fetching API key", resolve: async ({ credential }) => (credential?.key ? { auth: { apiKey: credential.key } } : undefined) } },
			models: [{ ...chat("fetch-1", "Fetch 1"), provider: "fetching" }],
			fetchModels: async () => fetched.map((model) => ({ ...model, provider: "fetching" })),
			api: openAIResponsesApi(),
		}));
		return models;
	};
	const providers = new Providers(home, credentials, () => "device", { builtins });
	await providers.addModel({ provider: "fetching", id: "fetch-2", basedOn: "fetch-1", contextWindow: 1000, maxTokens: 500, vision: false, thinkingLevels: [] });
	const before = providers.models.getModel("fetching", "fetch-2")!;
	assert.equal(before.baseUrl, standInUrl);
	assert.equal(providers.models.getModel("fetching", "fetch-2"), before, "the same object while nothing changed");
	fetched = [chat("fetch-1", "Fetch 1", { baseUrl: moved })];
	assert.deepEqual([...await providers.refreshCatalogs()], []);
	const after = providers.models.getModel("fetching", "fetch-2")!;
	assert.equal(after.baseUrl, moved);
	asked.length = 0;
	assert.equal((await providers.models.completeSimple(after, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] })).stopReason, "stop");
	assert.deepEqual(asked.map((a) => [a.url, a.authorization, a.model]), [["/moved/v1/responses", "Bearer sk-fetching", "fetch-2"]]);
	step("a refreshed catalog rebuilds the models added to it, not the ones built from its earlier copy");
} catch (error) {
	standIn.close();
	throw error;
}

// ---- A provider that cannot be asked (GitHub Copilot), or whose catalog the library refreshes itself (as Radius's), says
// first that pi² cannot read its added models: not "cannot be asked" or "up to date", in a refresh or the daily round, and
// nothing is asked or changed for it. Its list put right, it refreshes as before (#1751).

try {
	const home = mkdtempSync(join(tmpdir(), "pi2-added-unaskable-"));
	temporary.push(home);
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("github-copilot", async () => ({ type: "api_key", key: "copilot-fixture" }));
	await credentials.modify("dynamic", async () => ({ type: "api_key", key: "dynamic-fixture" }));
	let fetches = 0;
	const dynamicModel = () => ({ ...chat("dyn-1", "Dyn 1", { api: "pi-messages" }), provider: "dynamic" });
	const builtins = (options?: CreateModelsOptions) => {
		const models = createModels(options);
		models.setProvider(createProvider({
			id: "github-copilot",
			name: "GitHub Copilot",
			auth: { apiKey: { name: "Copilot key", resolve: async ({ credential }) => (credential?.key ? { auth: { apiKey: credential.key } } : undefined) } },
			models: [{ ...chat("copilot-1", "Copilot 1", { api: "openai-completions" }), provider: "github-copilot" }],
			api: openAICompletionsApi(),
		}));
		models.setProvider(createProvider({
			id: "dynamic",
			name: "Dynamic",
			auth: { apiKey: { name: "Dynamic key", resolve: async ({ credential }) => (credential?.key ? { auth: { apiKey: credential.key } } : undefined) } },
			models: [dynamicModel()],
			fetchModels: async () => {
				fetches++;
				return [dynamicModel()];
			},
			api: openAIResponsesApi(),
		}));
		return models;
	};
	const file = join(home, "added-models.json");
	const open = () => new Providers(home, credentials, () => "device", { builtins, hideNewModels: () => {} });
	const outcomes = async (round: Promise<RefreshResult>) => (await round).providers.map((p) => [p.id, p.outcome, p.why]).sort();
	const copilotCannot = "GitHub Copilot lists its models only to its own apps, so pi² cannot ask it which models you can use.";
	const healthy = async (providers: Providers) => {
		const before = fetches;
		assert.deepEqual(await outcomes(providers.refresh({ id: "github-copilot" })), [["github-copilot", "cannot", copilotCannot]]);
		assert.deepEqual(await outcomes(providers.refresh({ id: "dynamic" })), [["dynamic", "same", undefined]]);
		assert.ok(fetches > before, "the library refreshes a healthy provider's catalog");
		assert.deepEqual(await outcomes(providers.refreshStored()), [["dynamic", "same", undefined], ["github-copilot", "cannot", copilotCannot]]);
		assert.deepEqual((await providers.listProviders()).filter((p) => p.refreshFailed !== undefined).map((p) => p.id), []);
	};
	let providers = open();
	asked.length = 0;
	await healthy(providers);

	const unreadable = (name: string) => `pi² cannot read the list it saved of the models added to ${name}, so it has changed nothing and left that list as it was. ${name}'s own models still work. Keep that list: to add or remove models of it here again, correct it, or put back a copy pi² could read from a backup, as Models and providers in pi²'s documentation says.`;
	const refused = [["dynamic", "failed", unreadable("Dynamic")], ["github-copilot", "failed", unreadable("GitHub Copilot")]];
	// Damaged after it was read, then at the next start: the whole file, then null under each provider.
	for (const text of ['{"github-copilot": [', JSON.stringify({ "github-copilot": null, dynamic: null })]) {
		writeFileSync(file, text);
		for (const restart of [false, true]) {
			if (restart) providers = open();
			const before = fetches;
			for (const [id, outcome, why] of refused) {
				assert.deepEqual(await outcomes(providers.refresh({ id: id! })), [[id, outcome, why]], `${text}, ${id}`);
				assert.equal((await providers.listProviders()).find((p) => p.id === id)?.refreshFailed, why, "its Models… says the same after the refresh");
			}
			assert.deepEqual(await outcomes(providers.refreshStored()), refused, "the daily round says the same");
			assert.equal(fetches, before, "the library does not refresh its catalog meanwhile");
			assert.equal(readFileSync(file, "utf8"), text, "the list is kept byte for byte");
		}
	}

	writeFileSync(file, "{}");
	await healthy(providers);
	assert.deepEqual(asked.map((a) => a.url), [], "nothing was sent to the stand-in");
	assert.deepEqual(refusedOffLoopback.slice(), [], "nothing tried to leave loopback");
	step("a provider that cannot be asked, or whose catalog the library refreshes, says first that its added models cannot be read");
} catch (error) {
	standIn.close();
	throw error;
}

// ---- A real engine

const home = mkdtempSync(join(tmpdir(), "pi2-added-engine-"));
temporary.push(home);
const notApp = join(home, "not-app");
const appBundle = standInApp(`#!/bin/sh
if [ -f ${JSON.stringify(notApp)} ]; then
	echo '{"app":false,"why":"a test agent socket"}'
else
	echo '{"app":true,"why":"the stand-in Mac app"}'
fi
`);
// A model added by hand to the built-in OpenAI provider, based on a model the library has dropped, so it is used as
// stored, but on the address of OpenAI's catalog now, not the stale one stored with it (#1751). The engine's fetch sends
// that address to the stand-in, so nothing leaves loopback.
const openaiTemplate = getBuiltinModels("openai").find((model) => model.api === "openai-responses")!;
const staleUrl = new URL("/stale/v1", standInUrl).href;
const storedModel = (id: string) => ({ ...openaiTemplate, id, name: id, reasoning: false, thinkingLevelMap: undefined, baseUrl: staleUrl, headers: { "x-stale": "from the stored copy" }, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
const storedEntry = (id: string) => ({ id, name: id, basedOn: "a-model-the-library-dropped", contextWindow: 100_000, maxTokens: 4096, vision: false, thinkingLevels: [], addedAt: 1, model: storedModel(id) });
const thinking = storedEntry("gpt-test-thinking");
writeFileSync(join(home, "added-models.json"), JSON.stringify({ openai: [storedEntry("gpt-test-next"), storedEntry("gpt-test-works"), {
	...thinking, thinkingLevels: ["off", "low", "medium", "high"], model: { ...thinking.model, reasoning: true, thinkingLevelMap: { off: "none" } },
}] }));

// The engine is given only these of this process's variables, by name: no provider's key, sign-in, proxy, Node option or
// other way to reach a provider comes with them (#1751). HOME stays this Mac's: the test Keychain service is found through
// it, and a test engine with another HOME hangs at its Keychain step (#1347, as sidechat.ts says).
const KEPT = ["PATH", "HOME", "TMPDIR", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "PI2_RUN"];
const environment = Object.fromEntries(KEPT.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
let log = "";
// Each engine refuses, in its own process, every connection that is not to 127.0.0.1 or a Unix socket, as this process
// does: at the socket, below fetch, the other HTTP clients and TLS, so a redirect is refused too, before any name is
// looked up. Only the host and port are written down, to a file of the test's own, so a refusal the engine catches and
// carries on past still fails the test.
const barrierFolder = mkdtempSync(join(tmpdir(), "pi2-added-barrier-"));
temporary.push(barrierFolder);
const engineRefusals = join(barrierFolder, "refused.log");
function engineRefusedOffLoopback(): string[] {
	try {
		return readFileSync(engineRefusals, "utf8").split("\n").filter((line) => line !== "");
	} catch {
		return [];
	}
}
// Before the folders above are removed: a refusal anywhere fails the run, even one swallowed on the way to an assertion.
process.prependListener("exit", () => {
	const refused = [...refusedOffLoopback, ...engineRefusedOffLoopback()];
	if (refused.length === 0) return;
	process.stderr.write(`addedmodels.ts: refused connections off loopback, to ${refused.join(", ")}. Nothing in this test may reach a real provider: check where models are now sent.\n`);
	process.exitCode = 1;
});
function startEngine(modelRefresh = false): ChildProcess {
	const loopbackOnly = `import fs from "node:fs";
	import net from "node:net";
	import { syncBuiltinESMExports } from "node:module";
	import { dirname } from "node:path";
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
		fs.appendFileSync(${JSON.stringify(engineRefusals)}, where + "\\n");
		process.stderr.write("addedmodels.ts: the engine was refused a connection off loopback, to " + where + "\\n");
		const error = Object.assign(new Error("addedmodels.ts refused a connection off loopback, to " + where), { code: "ECONNREFUSED" });
		process.nextTick(() => this.destroy(error));
		return this;
	};
	const settings = ${JSON.stringify(join(home, "settings.json"))};
	const check = ${JSON.stringify(join(home, "inspect-settings-rename"))};
	const rename = fs.renameSync;
	fs.renameSync = (from, to) => {
		if (to === settings && fs.existsSync(check)) {
			if ((fs.statSync(dirname(from)).mode & 0o777) !== 0o700) throw new Error("settings staging directory is not private");
			if ((fs.statSync(from).mode & 0o777) !== (fs.statSync(to).mode & 0o777)) throw new Error("settings staged without the destination mode");
			if (fs.readFileSync(check, "utf8") === "fail") throw new Error("fixture settings rename refused");
		}
		return rename(from, to);
	};
	syncBuiltinESMExports();
	const original = globalThis.fetch;
	globalThis.fetch = (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.origin === "https://chatgpt.com" && url.pathname === "/backend-api/codex/models")
			return original(${JSON.stringify(new URL("/codex-models", standInUrl).href)}, init);
		if (url.origin === ${JSON.stringify(new URL(openaiTemplate.baseUrl).origin)}) {
			const to = new URL(url.pathname + url.search, ${JSON.stringify(standInUrl)}).href;
			return original(input instanceof Request ? new Request(to, input) : to, init);
		}
		if (url.hostname !== "127.0.0.1") throw new Error("The fixture only fetches from loopback");
		if (url.pathname === "/daily/models") init?.signal?.addEventListener("abort", () => process.stderr.write("the daily listing was cancelled\\n"), { once: true });
		return original(input, init);
	};`;
	const child = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(loopbackOnly)}`, join(import.meta.dirname, "..", "src", "main.ts")], {
		env: { ...environment, PI2_APP_BUNDLE: appBundle, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: KEYCHAIN_SERVICE, PI2_LOGIN_SHELL: "off", PI2_DEMO_TOKENS_PER_SECOND: "2000", PI2_MODEL_REFRESH: modelRefresh ? "1" : undefined },
		stdio: ["ignore", "ignore", "pipe"],
	});
	child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
		log += chunk;
		process.stderr.write(chunk);
	});
	return child;
}

type Item = { kind: string; text: string; stop?: string; error?: string | null };
type State = { busy: boolean; agent: { model: { provider: string; modelId: string }; thinkingLevel: string }; failure: { reason: string; detail: string | null } | null };
type Shown = { provider: string; id: string; name: string; thinkingLevels: string[]; contextWindow?: number; vision?: boolean; addedByHand?: boolean; hidden?: boolean; found?: string; new?: boolean; unlisted?: boolean };
class Client extends EngineClient {
	override conversations = new Map<number, { items: Item[]; state: State }>();
	models: Shown[] = [];
	usage: { key: string; tokens: number; cost: number; unpriced?: boolean }[] = [];
	override receive(message: any): void {
		if (message.event === "providers") this.models = message.models;
		if (message.event === "usage") this.usage = message.models;
		super.receive(message);
	}
	/** The conversation once its run has ended after `users` messages, answered or not. */
	ended(id: number, users: number): Promise<{ items: Item[]; state: State }> {
		return this.until(`conversation ${id} ended`, () => {
			const conv = this.conversations.get(id);
			if (conv === undefined || conv.state.busy || conv.items.filter((i) => i.kind === "user").length < users) return undefined;
			const answered = conv.items.filter((i) => i.kind === "assistant" && i.stop === "stop").length;
			return conv.state.failure !== null || answered >= users ? conv : undefined;
		});
	}
}

let engine = startEngine();
try {
	let client = await Client.connect(engine, home);
	await client.call("providers.setKey", { id: "openai", key: "sk-test-not-real" });
	await client.until("the added models offered", () => client.models.filter((m) => m.provider === "openai" && m.addedByHand === true).length === 3);
	step("models added by hand are offered once their provider has a key, marked as added by hand");

	// The stand-in answers one of them: its tokens are counted, and Usage says its price is not known.
	asked.length = 0;
	const { id: works } = await client.call("conversation.create", { model: { provider: "openai", modelId: "gpt-test-works" } });
	await client.call("conversation.open", { id: works });
	await client.call("submit", { id: works, text: "hello" });
	let conv = await client.ended(works, 1);
	assert.equal(conv.state.failure, null);
	assert.equal(conv.items.filter((i) => i.kind === "assistant").at(-1)?.text, "Hello from the stand-in.");
	assert.deepEqual(asked.map((a) => [a.url, a.authorization, a.model, a.stale]), [["/v1/responses", "Bearer sk-test-not-real", "gpt-test-works", undefined]]);
	const row = await client.until("its usage", () => client.usage.find((u) => u.key === "openai/gpt-test-works"));
	assert.deepEqual({ tokens: row.tokens, cost: row.cost, unpriced: row.unpriced }, { tokens: 46, cost: 0, unpriced: true });
	step("an added model answers on the provider's key; Usage counts its tokens and says its price is not known");

	// Off was copied from another model. The refusal is retried in place; the amended catalog and draft agree.
	const levels = ["low", "medium", "high", "xhigh", "max"];
	const { id: retried } = await client.call("conversation.create", { model: { provider: "openai", modelId: thinking.id } });
	await client.call("conversation.open", { id: retried });
	await client.call("submit", { id: retried, text: "Use the stand-in" });
	conv = await client.ended(retried, 1);
	assert.equal(conv.state.failure, null);
	assert.deepEqual(asked.filter((a) => a.model === thinking.id).map((a) => a.effort), ["none", "low"]);
	assert.deepEqual(conv.items.filter((a) => a.kind === "marker").map((a) => a.text), ["gpt-test-thinking refused the Off thinking level. Retried with Low."]);
	assert.equal(conv.items.filter((a) => a.kind === "assistant").length, 1);
	await client.until("corrected model menu", () => client.models.find((m) => m.id === thinking.id)?.thinkingLevels.join() === levels.join());
	assert.deepEqual((await client.call("providers.draftModel", { provider: "openai", id: thinking.id })).thinkingLevels, levels);
	await client.call("submit", { id: retried, text: "Again" });
	conv = await client.ended(retried, 2);
	assert.equal(conv.state.failure, null);
	assert.deepEqual(asked.filter((a) => a.model === thinking.id).map((a) => a.effort), ["none", "low", "low"]);
	assert.equal(conv.items.filter((a) => a.kind === "marker").length, 1);
	step("a refused thinking level is retried once and corrected in the model menu and draft");

	// The provider refuses the other: the conversation says so, in the provider's words, and names the model.
	const { id: refused } = await client.call("conversation.create", { model: { provider: "openai", modelId: "gpt-test-next" } });
	await client.call("conversation.open", { id: refused });
	await client.call("submit", { id: refused, text: "hello" });
	conv = await client.ended(refused, 1);
	assert.equal(conv.state.failure?.reason, "model_error");
	assert.match(conv.state.failure?.detail ?? "", /The model `gpt-test-next` does not exist or you do not have access to it\./);
	assert.match(conv.state.failure?.detail ?? "", /gpt-test-next was added by hand in Settings › Providers: if OpenAI does not offer it to this sign-in or key, or names it otherwise, choose another model or change the id there\.$/);
	step("a provider's refusal of an added model names it and says it was added by hand");

	// Removed while a conversation uses it: the next message ends the run with a message, and the engine carries on.
	await client.call("providers.removeModel", { provider: "openai", id: "gpt-test-next" });
	await client.until("the removed model gone", () => !client.models.some((m) => m.id === "gpt-test-next"));
	await assert.rejects(client.call("conversation.configure", { id: refused, model: { provider: "openai", modelId: "gpt-test-next" } }), /Unknown model: openai\/gpt-test-next/);
	const before = asked.length;
	await client.call("submit", { id: refused, text: "again" });
	conv = await client.ended(refused, 2);
	assert.equal(conv.state.failure?.reason, "no_model");
	assert.equal(
		conv.state.failure?.detail,
		"OpenAI has no model gpt-test-next now. A model added by hand and then removed, or one a provider no longer lists, cannot be used. Choose another model from the toolbar, then press Continue.",
	);
	assert.equal(asked.length, before, "nothing was sent for a model that is gone");
	// The person chooses another model and carries on.
	await client.call("conversation.configure", { id: refused, model: { provider: "demo", modelId: "demo-1" } });
	await client.call("continue", { id: refused });
	conv = await client.until("the conversation answered on the demo model", () => {
		const c = client.conversations.get(refused);
		return c !== undefined && !c.state.busy && c.state.failure === null && c.items.at(-1)?.kind === "assistant" ? c : undefined;
	});
	assert.match(conv.items.at(-1)?.text ?? "", /I am the demo model/);
	step("a conversation whose added model was removed stops with a message naming it, and carries on on another");

	// Added through the engine, kept across a restart.
	const draft = await client.call("providers.draftModel", { provider: "openai", id: "gpt-99-test" });
	assert.equal(draft.editing, false);
	await client.call("providers.addModel", { provider: "openai", id: "gpt-99-test", name: "GPT-99 Test", basedOn: draft.basedOn, contextWindow: draft.contextWindow, maxTokens: draft.maxTokens, vision: draft.vision, thinkingLevels: draft.thinkingLevels });
	await client.until("the new model offered", () => client.models.some((m) => m.id === "gpt-99-test" && m.addedByHand === true));
	client.close();
	await stop(engine);
	engine = startEngine();
	client = await Client.connect(engine, home);
	await client.until("the added models offered after a restart", () => {
		const ids = client.models.filter((m) => m.addedByHand === true).map((m) => m.id).sort();
		return ids.join(" ") === "gpt-99-test gpt-test-thinking gpt-test-works";
	});
	assert.deepEqual(client.models.find((m) => m.id === thinking.id)?.thinkingLevels, levels);
	step("models added in settings and their corrected thinking levels are kept across a restart");

	// An endpoint's own settings for each model, through the engine's door, as the Mac app and the phone are told them.
	const optionsSave = { name: "Options", baseUrl: new URL("/options", standInUrl).href, api: "openai-completions", key: "options-fixture-key" };
	const range = "from 1 to 9,007,199,254,740,991";
	for (const [models, refusal] of [
		[[{ id: "wide", contextWindow: 0 }], `The context size of wide must be a whole number of tokens, ${range}`],
		[[{ id: "wide", contextWindow: "65536" }], `The context size of wide must be a whole number of tokens, ${range}`],
		[[{ id: "wide", contextWindow: 2 ** 53 }], `The context size of wide must be a whole number of tokens, ${range}`],
		[[{ id: "wide", vision: "yes" }], "Seeing pictures for wide must be on or off (true or false)"],
		[[{ id: "wide", reasoning: 1 }], "Thinking for wide must be on or off (true or false)"],
		[[{ id: "wide" }, { id: " wide " }], "The model wide is listed twice"],
		[[{ id: 7 }], "Each of the endpoint's models needs its id, as the server names it"],
	] as const) {
		await assert.rejects(client.call("endpoints.save", { ...optionsSave, models }), { message: refusal });
	}
	assert.ok(!client.events.providers.providers.some((p: any) => p.name === "Options"));
	const { id: options } = await client.call("endpoints.save", { ...optionsSave, models: [
		{ id: "wide", contextWindow: 262_144, vision: true, reasoning: true },
		{ id: "plain", vision: false, reasoning: false },
		{ id: "bare" },
	] });
	const option = (id: string) => client.models.find((m) => m.provider === options && m.id === id);
	await client.until("the endpoint's models offered", () => option("bare"));
	assert.deepEqual([option("wide")?.contextWindow, option("wide")?.vision, option("wide")?.thinkingLevels.includes("high")], [262_144, true, true]);
	assert.deepEqual([option("plain")?.contextWindow, option("plain")?.vision, option("plain")?.thinkingLevels], [128_000, false, []]);
	assert.deepEqual([option("bare")?.contextWindow, option("bare")?.vision, option("bare")?.thinkingLevels], [128_000, false, []]);
	const shownEndpoint = () => client.events.providers.providers.find((p: any) => p.id === options).endpoint;
	assert.deepEqual(shownEndpoint().models, [{ id: "wide", contextWindow: 262_144, reasoning: true, vision: true }, { id: "plain", reasoning: false, vision: false }, { id: "bare" }]);
	assert.ok(!JSON.stringify(client.events.providers).includes("options-fixture-key"));
	await assert.rejects(client.call("endpoints.save", { ...optionsSave, id: options, models: [{ id: "wide", contextWindow: -1 }] }), { message: `The context size of wide must be a whole number of tokens, ${range}` });
	assert.equal(option("plain")?.contextWindow, 128_000, "a refused edit changes nothing");
	await client.call("endpoints.save", { name: "Options", baseUrl: optionsSave.baseUrl, api: "openai-completions", id: options, models: [{ id: "wide", contextWindow: 262_144, reasoning: true }, { id: "plain", contextWindow: 8192, vision: true, reasoning: false }] });
	await client.until("the edited endpoint's models offered", () => option("plain")?.contextWindow === 8192 && option("bare") === undefined);
	assert.deepEqual([option("wide")?.vision, option("plain")?.vision, option("plain")?.thinkingLevels], [false, true, []]);
	await client.call("endpoints.remove", { id: options });
	await client.until("the endpoint removed", () => option("wide") === undefined);
	step("endpoint models keep their context size, pictures and thinking through the engine; malformed ones are refused");

	await client.call("providers.logout", { id: "openai" });
	const endpoint = async (path: string) => (await client.call("endpoints.save", {
		name: new URL(path, standInUrl).pathname, baseUrl: new URL(path, standInUrl).href, api: "openai-responses", models: [{ id: "initial" }, { id: "next-model-0" }], key: refreshKey,
	})).id as string;
	const daily = await endpoint("/daily");
	const failures = [await endpoint(`/failed-echo?code=${shortCode}`), await endpoint(`/failed-plain?code=${shortCode}`)];
	const unconfirmed = await endpoint("/unconfirmed");
	const next = () => client.models.find((m) => m.provider === daily && m.id === "next-model");
	const dailyHits = () => asked.filter((a) => a.url === "/daily/models");
	const assertScrubbed = (value: unknown) => {
		const serialized = JSON.stringify(value);
		for (const fragment of [refreshKey, "fixture-refresh", "private-value-1594"]) assert.ok(!serialized.includes(fragment));
	};
	assert.deepEqual(await client.call("connection.mayAnswer"), { mayAnswer: true, why: "the stand-in Mac app" });
	writeFileSync(notApp, "");
	const agent = await Client.connect(engine, home);
	try {
		assert.equal((await agent.call("connection.mayAnswer")).mayAnswer, false);
		const before = asked.length;
		for (const method of ["providers.refresh", "providers.seen"]) {
			await assert.rejects(agent.call(method, { id: daily }), /only.*app|app.*alone/i);
		}
		assert.equal(asked.length, before);
	} finally {
		agent.close();
		rmSync(notApp);
	}
	await assert.rejects(client.call("providers.refresh", { id: 1 }), /Missing id/);
	await assert.rejects(client.call("providers.seen"), /Missing id/);
	await assert.rejects(client.call("providers.refresh", { id: "unknown" }), /Unknown provider: unknown/);
	await assert.rejects(client.call("providers.seen", { id: "unknown" }), /Unknown provider: unknown/);
	const sheet = client.models.filter((m) => m.provider === daily).map((m) => m.id);
	assert.deepEqual(sheet.sort(), ["initial", "next-model-0"]);
	const single = await client.call("providers.refresh", { id: daily });
	assert.equal(typeof single.at, "number");
	assert.deepEqual(single.providers, [{
		id: daily, name: "/daily", asked: new URL(standInUrl).origin, outcome: "new", added: [{ id: "next-model", name: "Next Model" }], unplaced: [],
	}]);
	assert.deepEqual([next()?.found, next()?.new, next()?.hidden], ["refresh", true, true], "already announced when the request answers");
	const settingsPath = join(home, "settings.json");
	assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")).hiddenModels[daily], ["next-model"]);
	const inspect = join(home, "inspect-settings-rename");
	const stageLeft = () => readdirSync(home).filter((name) => name.startsWith("settings.json.") && name.includes(".new"));
	writeFileSync(inspect, "check");
	for (const mode of [0o600, 0o644]) {
		chmodSync(settingsPath, mode);
		await client.call("providers.setHiddenModels", { id: daily, known: sheet, hidden: [] });
		assert.equal(statSync(settingsPath).mode & 0o777, mode);
		assert.deepEqual(stageLeft(), []);
	}
	const oldSettings = readFileSync(settingsPath);
	writeFileSync(inspect, "fail");
	await assert.rejects(client.call("providers.setHiddenModels", { id: daily, known: sheet, hidden: ["initial"] }), /fixture settings rename refused/);
	assert.deepEqual(readFileSync(settingsPath), oldSettings);
	assert.deepEqual(stageLeft(), []);
	rmSync(inspect);
	assert.deepEqual(await client.call("providers.setHiddenModels", { id: daily, known: sheet, hidden: ["initial"] }), { hidden: ["next-model", "initial"] });
	assert.deepEqual(await client.call("providers.setHiddenModels", { id: daily, known: sheet, newest: true }), { hidden: ["next-model"] },
		"the newer model outside the old sheet cannot win the family's newest slot or become shown");
	assert.equal(statSync(settingsPath).mode & 0o777, 0o644);
	assert.deepEqual(await client.call("providers.setHiddenModels", { id: daily, known: [...sheet, "next-model", "next-model-999"], newest: true }), { hidden: ["next-model-0", "next-model-999"] });
	assert.deepEqual(await client.call("providers.setHiddenModels", { id: daily, hidden: [] }), { hidden: [] }, "without known, visibility is still replaced wholesale");
	await client.call("providers.setHiddenModels", { id: daily, hidden: ["next-model"] });
	await client.call("providers.seen", { id: daily });
	assert.deepEqual([next()?.found, next()?.new, next()?.hidden], ["refresh", undefined, true]);
	anotherModel = true;
	renameSync(settingsPath, `${settingsPath}.saved`);
	mkdirSync(settingsPath);
	try {
		const blocked = await client.call("providers.refresh", { id: daily });
		assert.deepEqual([blocked.providers[0].outcome, blocked.providers[0].added], ["failed", []]);
		assert.ok(!client.models.some((m) => m.provider === daily && m.id === "another-model"));
	} finally {
		rmSync(settingsPath, { recursive: true });
		renameSync(`${settingsPath}.saved`, settingsPath);
		anotherModel = false;
	}

	await client.call("providers.setHiddenModels", { id: daily, hidden: [] });
	const model = { provider: daily, modelId: "next-model" };
	await client.call("settings.setAgentDefault", { model });
	const { id: continuing } = await client.call("conversation.create", { chat: true, model });
	const { id: pinned } = await client.call("agents.save", { agent: { name: "Pinned to the listed model", model } });
	const demo = { provider: "demo", modelId: "demo-1" };
	const { id: other } = await client.call("conversation.create", { chat: true, model: demo });
	await client.call("conversation.open", { id: continuing });
	giveRefreshList = false;
	const all = await client.call("providers.refresh");
	assert.deepEqual(all.providers.map((p: any) => [p.id, p.outcome]).sort(), [[daily, "same"], ...failures.map((id) => [id, "failed"]), [unconfirmed, "same"]].sort());
	assertScrubbed(all);
	for (const id of failures) assert.equal(client.events.providers.providers.find((p: any) => p.id === id).refreshFailed, "pi² could not refresh its list of models.");
	assertScrubbed(client.events.providers);
	assert.deepEqual([next()?.found, next()?.unlisted, next()?.hidden], ["refresh", true, true]);
	for (const known of [undefined, [...sheet, "next-model"]]) {
		assert.deepEqual(await client.call("providers.setHiddenModels", { id: daily, newest: true, known }), { hidden: ["next-model"] });
		assert.equal(client.models.find((m) => m.provider === daily && m.id === "next-model-0")?.hidden, false);
	}
	step("Newest Only keeps the older listed model shown when its family's newest is unlisted");
	assert.deepEqual(client.events.providers.defaultModel, { provider: "demo", modelId: "demo-1" });
	await assert.rejects(client.call("settings.setAgentDefault", { model }), /Model is not available/);
	await assert.rejects(client.call("chat.set", { defaultModel: model }), /Unknown model/);
	const unknown = { message: `Unknown model: ${daily}/next-model` };
	await assert.rejects(client.call("conversation.create", { chat: true, model }), unknown);
	await assert.rejects(client.call("conversation.configure", { id: other, model }), unknown);
	await client.call("conversation.configure", { id: continuing, model, thinkingLevel: "low" });
	await client.until("the existing chat can keep its unlisted model while changing thinking", () => client.conversations.get(continuing)?.state.agent.thinkingLevel === "low");
	const { id: started } = await client.call("conversation.create", { agentId: pinned });
	await client.call("conversation.open", { id: started });
	assert.deepEqual((await client.until("an agent starts on its saved model", () => client.conversations.get(started)?.state.agent.model)), model);
	await client.call("submit", { id: continuing, text: "Continue on the unlisted model" });
	assert.equal((await client.ended(continuing, 1)).state.failure, null);
	assert.equal((await client.until("the refresh model's unpriced usage", () => client.usage.find((u) => u.key === `${daily}/next-model`))).unpriced, true);
	step("refresh and seen go through the Mac request door; the adapter hides new endpoint models and unlisted ones are not defaults");

	// Store the state left by a key write that could not be confirmed, while the credential still exists.
	client.close();
	await stop(engine);
	const endpointsPath = join(home, "endpoints.json");
	const endpoints = JSON.parse(readFileSync(endpointsPath, "utf8"));
	endpoints.find((one: any) => one.id === unconfirmed).keyUnconfirmed = true;
	writeFileSync(endpointsPath, JSON.stringify(endpoints));
	// Match the child engine's store without using the default macOS Keychain service.
	const store = process.platform === "darwin" ? new KeychainCredentialStore(home, KEYCHAIN_SERVICE) : credentialStore(home);
	await store.modify("openai-codex", async () => ({ type: "oauth", access: "fixture-codex-access", refresh: "fixture-codex-refresh", accountId: "fixture-codex-id", expires: Date.now() + 86_400_000 }));
	asked.length = 0;
	log = "";
	engine = startEngine();
	client = await Client.connect(engine, home);
	await client.until("the stored endpoint in the development greeting", () => client.events.providers?.providers.some((p: any) => p.id === daily && p.status !== null));
	client.close();
	await stop(engine);
	const offLine = "Automatic model refresh is off for this development engine.";
	await until("the startup opt-out line", () => log.includes(offLine));
	assert.equal(log.split(offLine).length - 1, 1);
	assert.equal(asked.length, 0, "without the switch, no stand-in is asked at startup");
	step("a development engine with stored credentials does not automatically ask providers without the switch");

	log = "";
	holdDaily = true;
	engine = startEngine(true);
	client = await Client.connect(engine, home);
	await client.until("the Mac greeting while the startup round waits", () => client.events.providers);
	assert.equal((await client.call("engine.info")).pid, engine.pid);
	await client.until("one startup listing", () => finishDaily);
	finishDaily!();
	await client.until("the timer's result", () =>
		client.events.providers.providers.some((p: any) => p.id === unconfirmed && /could not save this endpoint's key/.test(p.refreshFailed)));
	assert.deepEqual(dailyHits().map((a) => a.authorization), [`Bearer ${refreshKey}`]);
	assert.ok(!asked.some((a) => a.url === "/unconfirmed/models"));
	for (const id of failures) {
		const failureLines = () => log.split("\n").filter((line) => line.includes(`refreshing ${id}'s list of models failed:`));
		await until("the timer's log line", () => failureLines().length > 0);
		assert.deepEqual(failureLines().map((line) => line.split("list of models failed: ")[1]), ["pi² could not refresh its list of models."]);
		assert.equal(client.events.providers.providers.find((p: any) => p.id === id).refreshFailed, "pi² could not refresh its list of models.");
	}
	step("short endpoint values suppress refusal text in the event and log, whether echoed in another hex case or absent");
	assertScrubbed(log);
	assertScrubbed(client.events.providers);
	assert.ok(!JSON.stringify(client.events.providers).includes('"keyUnconfirmed"'));
	const subscription = client.models.find((m) => m.provider === "openai-codex" && m.id === "gpt-99-astra");
	assert.deepEqual([subscription?.found, subscription?.new, subscription?.hidden], ["refresh", true, false]);
	assert.equal(JSON.parse(readFileSync(settingsPath, "utf8")).hiddenModels?.["openai-codex"], undefined);
	step("the wired startup round does not hold the greeting, logs a listing refusal once, and skips an unconfirmed key");

	// A conversation on that endpoint stops before anything is sent, and says what to do; one on an endpoint whose key is
	// its own still runs with it (#1745).
	const sentBefore = asked.length;
	const { id: stale } = await client.call("conversation.create", { chat: true, model: { provider: unconfirmed, modelId: "initial" } });
	await client.call("conversation.open", { id: stale });
	await client.call("submit", { id: stale, text: "hello" });
	assert.match((await client.ended(stale, 1)).state.failure?.detail ?? "", /pi² could not save this endpoint's key\. Save the endpoint with its key again\./);
	const { id: own } = await client.call("conversation.create", { chat: true, model: { provider: daily, modelId: "initial" } });
	await client.call("conversation.open", { id: own });
	await client.call("submit", { id: own, text: "hello" });
	assert.equal((await client.ended(own, 1)).state.failure, null);
	assert.deepEqual(asked.slice(sentBefore).filter((a) => a.method === "POST").map((a) => [a.url, a.authorization]), [["/daily/responses", `Bearer ${refreshKey}`]]);
	step("a conversation on an endpoint whose key could not be confirmed sends nothing and says so; another endpoint's runs");
	client.close();
	await stop(engine);
	finishDaily = undefined;
	log = "";
	engine = startEngine(true);
	client = await Client.connect(engine, home);
	await client.until("startup listing in flight before stop", () => finishDaily);
	client.close();
	await stop(engine);
	await until("the abort of the listing", () => log.includes("the daily listing was cancelled"));
	step("stopping the engine cancels its in-flight startup listing");
	finishDaily!();

	finishDaily = undefined;
	log = "";
	anotherModel = true;
	engine = startEngine();
	client = await Client.connect(engine, home);
	await client.until("the greeting before manual refresh", () => client.events.providers);
	const beforeStop = [settingsPath, endpointsPath].map((path) => readFileSync(path, "utf8"));
	const beforeEvent = client.events.providers;
	const manual = assert.rejects(client.call("providers.refresh", { id: daily }), /closed|aborted/);
	await client.until("manual listing in flight before stop", () => finishDaily);
	const stopping = stop(engine);
	await until("the manual listing was aborted", () => log.includes("the daily listing was cancelled"));
	finishDaily!();
	await stopping;
	await manual;
	assert.deepEqual([settingsPath, endpointsPath].map((path) => readFileSync(path, "utf8")), beforeStop);
	assert.equal(client.events.providers, beforeEvent, "no provider event was announced after the held listing");
	step("engine shutdown also cancels a Mac-started listing without writing or announcing");

	// OpenAI's added models saved as something pi² cannot read, as a restore may leave them: a conversation on one of them
	// is held, says plainly that pi² cannot check the model (not that it was added by hand), sends nothing, and the file is
	// kept byte for byte (#1751). The same state is what a paired iPhone is sent.
	const addedPath = join(home, "added-models.json");
	const unreadableBytes = JSON.stringify({ ...JSON.parse(readFileSync(addedPath, "utf8")), openai: null });
	writeFileSync(addedPath, unreadableBytes);
	engine = startEngine();
	client = await Client.connect(engine, home);
	await client.call("conversation.open", { id: works });
	await client.until("the conversation opened", () => client.conversations.get(works));
	const sentBeforeUnchecked = asked.length;
	await client.call("submit", { id: works, text: "On a list pi² cannot read" });
	conv = await client.ended(works, 2);
	assert.deepEqual([conv.state.failure?.reason, conv.state.agent.model], ["no_model", { provider: "openai", modelId: "gpt-test-works" }]);
	assert.equal(
		conv.state.failure?.detail,
		"pi² cannot read the list it saved of the models added to OpenAI, so it cannot check gpt-test-works, which OpenAI's own list does not have. pi² has not sent this to any other model. Choose another model from the toolbar, then press Continue.",
	);
	assert.equal(asked.length, sentBeforeUnchecked, "nothing was sent for a model pi² cannot check");
	client.close();
	await stop(engine);
	assert.equal(readFileSync(addedPath, "utf8"), unreadableBytes, "the list it cannot read is kept as it was");
	step("a conversation on a model pi² cannot check while its provider's added models cannot be read is held and says so, not that it was added by hand");
} finally {
	await stop(engine);
	standIn.close();
}
assert.deepEqual([...refusedOffLoopback, ...engineRefusedOffLoopback()], [], "nothing, here or in an engine, tried to leave loopback");
step("no connection off loopback was refused, here or in any engine");
