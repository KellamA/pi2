// Asking a provider which models a key or sign-in can use, and refreshing the catalogs the library refreshes itself
// (#259): src/modellists.ts and src/providers.ts against stand-in providers whose addresses are a stand-in server on
// 127.0.0.1, answering as ChatGPT's Codex service, Anthropic, OpenAI and Google answer. No real provider is called.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Api, createModels, type CreateModelsOptions, createProvider, InMemoryCredentialStore, type Model } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { providersEvent, wireDefaultModel } from "../src/defaultmodel.ts";
import { CODEX_CLIENT_VERSION } from "../src/modellists.ts";
import { startDailyRefresh } from "../src/modelrefresh.ts";
import { Providers, type RefreshResult } from "../src/providers.ts";

function step(name: string): void {
	console.log(`ok  ${name}`);
}

const home = mkdtempSync(join(tmpdir(), "pi2-lists-"));
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

/** A ChatGPT token as the Codex service reads it: a JWT naming the account. */
const token = ["e30", Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } })).toString("base64url"), "sig"].join(".");

type Asked = { path: string; headers: Record<string, string | string[] | undefined> };
const asked: Asked[] = [];
const codexPath = "/backend-api/codex/models?client_version=";
const astra = { slug: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", minimal_client_version: "0.177.0", supported_reasoning_levels: [{ effort: "high" }, { effort: "ultra" }, { effort: "persistent" }] };
let codexReply: "list" | "refuse-ceiling" | "not-json" | "no-models" | "refuse-both" = "list";
const refreshKey = "opaque-fixture-secret";
const refreshHeader = "private-header-value";
const echoedKey = "sk-abcdefghijklmnopqrstuvwxyz123456";
let bulk: unknown[] | "fail" = [];
let endpointModels: unknown[] = [{ id: "already" }, { id: "endpoint-fresh", name: "Fresh Endpoint", context_length: 4000, max_tokens: 500, vision: true, thinking_levels: ["off", "high"] }];
let opusReply: "list" | "gone" | "partial" = "list";
const json = (response: import("node:http").ServerResponse, status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const standIn = createServer((request, response) => {
	const path = request.url ?? "";
	asked.push({ path, headers: request.headers });
	if (path.startsWith(codexPath)) {
		const version = path.slice(codexPath.length);
		if (version !== CODEX_CLIENT_VERSION) {
			if (codexReply === "refuse-ceiling" || codexReply === "refuse-both") return json(response, 400, { error: { message: "Unrecognized client version" } });
			if (codexReply === "not-json") return response.writeHead(200, { "content-type": "text/plain" }).end("No list here");
			if (codexReply === "no-models") return json(response, 200, {});
		} else if (codexReply === "refuse-both") {
			return json(response, 403, { error: { message: "This account cannot list models" } });
		} else if (codexReply !== "list") {
			return json(response, 200, { models: [{ slug: "fallback-model" }] });
		}
		return json(response, 200, {
			models: [
				{ slug: "gpt-6.1-sol", display_name: "GPT-6.1 Sol", visibility: "list" },
				{ slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", context_window: 600_000, input_modalities: ["text", "image"], supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }], visibility: "list" },
				{ slug: "codex-internal", display_name: "Internal", visibility: "hide" },
				...(version.localeCompare(astra.minimal_client_version, "en", { numeric: true }) >= 0 ? [astra] : []),
			],
		});
	}
	if (path === "/anthropic/v1/models?limit=1000") {
		if (opusReply === "gone") return json(response, 200, { data: [] });
		if (opusReply === "partial") return json(response, 200, { data: [], has_more: true });
		return json(response, 200, {
			data: [
				{ type: "model", id: "claude-opus-6", display_name: "Claude Opus 6", max_input_tokens: 1_000_000, max_tokens: 128_000, capabilities: { image_input: { supported: true }, thinking: { supported: true }, effort: { low: { supported: true }, high: { supported: true }, max: { supported: true } } }, lifecycle: "active" },
				{ type: "model", id: "claude-opus-1", display_name: "Claude Opus 1", lifecycle: "retired" },
			],
			has_more: true,
			last_id: "claude-opus-1",
		});
	}
	if (path === "/anthropic/v1/models?limit=1000&after_id=claude-opus-1") return json(response, 200, { data: [{ type: "model", id: "claude-opus-5-5", display_name: "Claude Opus 5.5" }], has_more: false });
	if (path === "/openai/v1/models") return json(response, 200, { object: "list", data: [{ id: "gpt-6.1-sol", object: "model" }, { id: "gpt-6.3", object: "model", context_window: 64_000 }] });
	if (path === "/google/v1beta/models?pageSize=1000") {
		return json(response, 200, {
			models: [
				{ name: "models/gemini-9-pro", displayName: "Gemini 9 Pro", inputTokenLimit: 2_000_000, outputTokenLimit: 65_536, supportedGenerationMethods: ["generateContent"] },
				{ name: "models/embedding-9", supportedGenerationMethods: ["embedContent"] },
			],
		});
	}
	if (path === "/bulk/v1/models") {
		if (bulk === "fail") return json(response, 403, { error: { message: `Subscription required. x-private-proof: ${request.headers["x-private-proof"]}; key ${refreshKey}; ${echoedKey}; https://service.invalid/private?access=no-peeking; /models?cursor=hidden-cursor` } });
		return json(response, 200, { data: bulk });
	}
	if (path === "/env/v1/models") return json(response, 200, { data: [{ id: "env-2" }] });
	if (path === "/endpoint/v1/models") return json(response, 200, { models: endpointModels });
	if (path === "/keyless/v1/models") return json(response, 200, { data: [] });
	if (path === "/refuse/v1/models") return json(response, 401, { error: { message: "Incorrect API key provided: sk-abcdefghijklmnopqrstuvwxyz123456.", type: "invalid_request_error" } });
	if (path === "/redirect/v1/models") return response.writeHead(302, { location: "http://elsewhere.invalid/v1/models" }).end();
	json(response, 404, { error: { message: `No route ${path}` } });
});
await new Promise<void>((resolve) => standIn.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(standIn.address() as { port: number }).port}`;

function chat(id: string, api: string, baseUrl: string, extra: Partial<Model<Api>> = {}): Model<Api> {
	return { id, name: id, api, provider: "", baseUrl, reasoning: true, input: ["text", "image"], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextWindow: 272_000, maxTokens: 64_000, ...extra } as Model<Api>;
}
const oauth = { name: "Sign-in", isSubscription: true, login: async () => Promise.reject(new Error("not in a test")), refresh: async (c: never) => c, toAuth: async (c: { access: string }) => ({ apiKey: c.access }) };
const keyAuth = (name: string) => ({ name, resolve: async ({ credential }: { credential?: { key?: string } }) => (credential?.key ? { auth: { apiKey: credential.key } } : undefined) });
let fetched = 0;

function standIns(options?: CreateModelsOptions) {
	const models = createModels(options);
	const add = (id: string, name: string, auth: object, list: Model<Api>[], extra: object = {}) =>
		models.setProvider(createProvider({ id, name, auth: auth as never, models: list.map((model) => ({ ...model, provider: id })), api: openAIResponsesApi(), ...extra }));
	add("openai-codex", "OpenAI Codex", { oauth }, [chat("gpt-6.1-sol", "openai-codex-responses", `${origin}/backend-api`)]);
	add("anthropic", "Anthropic", { apiKey: keyAuth("Anthropic API key"), oauth }, [chat("claude-opus-5-5", "anthropic-messages", `${origin}/anthropic`)]);
	add("openai", "OpenAI", { apiKey: keyAuth("OpenAI API key"), oauth }, [chat("gpt-6.1-sol", "openai-responses", `${origin}/openai/v1`)]);
	add("google", "Google", { apiKey: keyAuth("Google API key") }, [chat("gemini-8-pro", "google-generative-ai", `${origin}/google/v1beta`)]);
	add("github-copilot", "GitHub Copilot", { apiKey: keyAuth("Copilot"), oauth }, [chat("gpt-6.1-sol", "openai-completions", `${origin}/copilot`)]);
	add("refuser", "Refuser", { apiKey: keyAuth("Refuser API key") }, [chat("r-1", "openai-completions", `${origin}/refuse/v1`)]);
	add("redirector", "Redirector", { apiKey: keyAuth("Redirector API key") }, [chat("r-1", "openai-completions", `${origin}/redirect/v1`)]);
	add("cloudy", "Cloudy", { apiKey: keyAuth("Cloudy API key") }, [chat("c-1", "openai-completions", "https://api.example.invalid/accounts/{ACCOUNT}/v1")]);
	add("bulk", "Bulk", { apiKey: { name: "Bulk key", resolve: async ({ credential }: { credential?: { key?: string } }) => credential?.key ? { auth: { apiKey: credential.key, headers: { "x-private-proof": refreshHeader } } } : undefined } }, [chat("bulk-1", "openai-responses", `${origin}/bulk/v1`)]);
	add("env", "Environment", { apiKey: { name: "Environment key", resolve: async () => process.env.PI2_TEST_MODELLISTS_KEY ? { auth: { apiKey: process.env.PI2_TEST_MODELLISTS_KEY } } : undefined } }, [chat("env-1", "openai-responses", `${origin}/env/v1`)]);
	// A provider whose catalog the library refreshes itself, as pi-ai's Radius is.
	add("dynamic", "Dynamic", { apiKey: keyAuth("Dynamic API key") }, [chat("dyn-1", "pi-messages", `${origin}/dynamic`)], {
		fetchModels: async () => {
			fetched++;
			return [{ ...chat("dyn-2", "pi-messages", `${origin}/dynamic`), provider: "dynamic" }];
		},
	});
	return models;
}

const credentials = new InMemoryCredentialStore();
const open = () => new Providers(home, credentials, () => "device", { builtins: standIns });
let providers = open();

// What settings say of each provider.
await credentials.modify("openai-codex", async () => ({ type: "oauth", access: token, refresh: "r", expires: Date.now() + 3_600_000 }));
await credentials.modify("github-copilot", async () => ({ type: "api_key", key: "copilot-key" }));
await credentials.modify("cloudy", async () => ({ type: "api_key", key: "cloudy-key" }));
await credentials.modify("dynamic", async () => ({ type: "api_key", key: "dyn-key" }));
const info = new Map((await providers.listProviders()).map((p) => [p.id, p.ask]));
assert.deepEqual(info.get("openai-codex"), { can: true, url: origin });
assert.deepEqual(info.get("github-copilot"), { can: false, why: "GitHub Copilot lists its models only to its own apps, so pi² cannot ask it which models you can use." });
assert.deepEqual(info.get("cloudy"), { can: false, why: "pi² does not know how to ask Cloudy which models it serves." });
assert.deepEqual(info.get("dynamic"), { can: true, url: null });
assert.equal(info.get("anthropic"), null, "not signed in and no key: nothing to ask with");
assert.equal(info.get("demo"), null);
step("settings are told which providers can be asked, where, and why not");

await test("Codex lists a model that requires a newer release, leaving out unknown thinking levels", async () => {
	asked.length = 0;
	assert.deepEqual(await providers.askProvider("openai-codex"), {
		provider: "openai-codex",
		providerName: "OpenAI Codex",
		asked: origin,
		refreshed: false,
		catalogCount: 1,
		models: [
			{ id: "gpt-6.3-astra", name: "GPT-6.3 Astra", known: false, addedByHand: false },
			{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", known: false, addedByHand: false },
			{ id: "gpt-6.1-sol", name: "GPT-6.1 Sol", known: true, addedByHand: false },
		],
	});
	assert.deepEqual(asked.map((a) => a.path), [`${codexPath}999.0.0`]);
	assert.equal(asked[0]!.headers.authorization, `Bearer ${token}`);
	assert.equal(asked[0]!.headers["chatgpt-account-id"], "acct-1");
	assert.deepEqual(providers.draftModel("openai-codex", "gpt-6.3-astra").thinkingLevels, ["off", "high"]);
	// What it said of the new model comes before what the newest of its family has.
	const draft = providers.draftModel("openai-codex", "gpt-6.2-sol");
	assert.deepEqual(
		{ name: draft.name, contextWindow: draft.contextWindow, maxTokens: draft.maxTokens, vision: draft.vision, thinkingLevels: draft.thinkingLevels, told: draft.told, basedOn: draft.basedOn },
		{ name: "GPT-6.2 Sol", contextWindow: 600_000, maxTokens: 64_000, vision: true, thinkingLevels: ["off", "low", "medium", "high", "xhigh"], told: ["context size", "name", "pictures", "thinking levels"], basedOn: "gpt-6.1-sol" },
	);
});

await test("Codex falls back to the real release when the ceiling does not yield a list", async () => {
	for (const reply of ["refuse-ceiling", "not-json", "no-models"] as const) {
		codexReply = reply;
		asked.length = 0;
		const listing = await providers.askProvider("openai-codex");
		assert.deepEqual(asked.map((a) => a.path), [`${codexPath}999.0.0`, `${codexPath}0.177.3`], reply);
		assert.equal(listing.asked, origin);
		assert.deepEqual(listing.models.map((m) => m.id), ["fallback-model"]);
	}
});

await test("Codex reports only the second answer when both requests are refused", async () => {
	codexReply = "refuse-both";
	asked.length = 0;
	await assert.rejects(providers.askProvider("openai-codex"), {
		message: "OpenAI Codex answered 403: This account cannot list models. It may not let this key or sign-in list its models: add a model by its id instead.",
	});
	assert.deepEqual(asked.map((a) => a.path), [`${codexPath}999.0.0`, `${codexPath}0.177.3`]);
});

// Anthropic with a key, two pages; retired models left out.
await credentials.modify("anthropic", async () => ({ type: "api_key", key: "sk-ant-key" }));
asked.length = 0;
let listing = await providers.askProvider("anthropic");
assert.deepEqual(listing.models.map((m) => [m.id, m.known]), [["claude-opus-6", false], ["claude-opus-5-5", true]]);
assert.deepEqual(asked.map((a) => [a.path, a.headers["x-api-key"], a.headers["anthropic-version"], a.headers.authorization]), [
	["/anthropic/v1/models?limit=1000", "sk-ant-key", "2023-06-01", undefined],
	["/anthropic/v1/models?limit=1000&after_id=claude-opus-1", "sk-ant-key", "2023-06-01", undefined],
]);
const opus = providers.draftModel("anthropic", "claude-opus-6");
assert.deepEqual([opus.contextWindow, opus.maxTokens, opus.vision, opus.thinkingLevels], [1_000_000, 128_000, true, ["off", "low", "high", "max"]]);
// With a Claude sign-in instead: the token as a bearer, with the beta Anthropic asks of a sign-in.
await credentials.modify("anthropic", async () => ({ type: "oauth", access: "sk-ant-oat-token", refresh: "r", expires: Date.now() + 3_600_000 }));
asked.length = 0;
await providers.askProvider("anthropic");
assert.deepEqual([asked[0]!.headers.authorization, asked[0]!.headers["anthropic-beta"], asked[0]!.headers["x-api-key"]], ["Bearer sk-ant-oat-token", "oauth-2025-04-20", undefined]);
step("Anthropic is asked with a key or a Claude sign-in, page by page");

// OpenAI with a key, and with a ChatGPT sign-in, whose token is for the same API.
await credentials.modify("openai", async () => ({ type: "api_key", key: "sk-openai" }));
asked.length = 0;
listing = await providers.askProvider("openai");
assert.deepEqual(listing.models.map((m) => [m.id, m.known]), [["gpt-6.3", false], ["gpt-6.1-sol", true]]);
assert.equal(providers.draftModel("openai", "gpt-6.3").contextWindow, 64_000);
await credentials.modify("openai", async () => ({ type: "oauth", access: "chatgpt-token", refresh: "r", expires: Date.now() + 3_600_000 }));
await providers.askProvider("openai");
assert.deepEqual(asked.map((a) => [a.path, a.headers.authorization]), [["/openai/v1/models", "Bearer sk-openai"], ["/openai/v1/models", "Bearer chatgpt-token"]]);
step("OpenAI is asked with a key or a ChatGPT sign-in");

// Google, with a key; models that cannot chat left out.
await credentials.modify("google", async () => ({ type: "api_key", key: "g-key" }));
asked.length = 0;
listing = await providers.askProvider("google");
assert.deepEqual(listing.models.map((m) => m.id), ["gemini-9-pro"]);
assert.equal(asked[0]!.headers["x-goog-api-key"], "g-key");
assert.equal(providers.draftModel("google", "gemini-9-pro").contextWindow, 2_000_000);
step("Google is asked with a key");

// Refusals and the rest say plainly what happened, and keys are not repeated.
await credentials.modify("refuser", async () => ({ type: "api_key", key: "sk-refused" }));
await assert.rejects(providers.askProvider("refuser"), (error: Error) => {
	assert.equal(error.message, "Refuser answered 401: invalid_request_error: Incorrect API key provided: [key]. It may not let this key or sign-in list its models: add a model by its id instead.");
	assert.doesNotMatch(error.message, /sk-abcdefghijklmnopqrstuvwxyz123456/);
	return true;
});
await credentials.modify("redirector", async () => ({ type: "api_key", key: "sk-redirect" }));
asked.length = 0;
await assert.rejects(providers.askProvider("redirector"), /Redirector sent pi² on to elsewhere\.invalid, which pi² does not follow: only 127\.0\.0\.1:\d+ is asked\.$/);
assert.deepEqual(asked.map((a) => a.path), ["/redirect/v1/models"], "a redirect elsewhere is not followed");
await assert.rejects(providers.askProvider("github-copilot"), /GitHub Copilot lists its models only to its own apps/);
await assert.rejects(providers.askProvider("anthropic-not-there"), /Unknown provider/);
await credentials.delete("refuser");
await assert.rejects(providers.askProvider("refuser"), /Sign in to Refuser or add its key first/);
step("a refusal, a redirect and a provider that cannot be asked are said plainly, without the key");

// The library's own refresh: at start for providers with a stored credential, kept for the next start, and on asking.
// An added model the refreshed list comes to have gives way to it.
await providers.addModel({ provider: "dynamic", id: "dyn-2", basedOn: "dyn-1", contextWindow: 1000, maxTokens: 100, vision: false, thinkingLevels: [] });
assert.equal(providers.isAddedByHand("dynamic", "dyn-2"), true);
const errors = await providers.refreshCatalogs();
assert.equal(errors.size, 0);
assert.equal(fetched, 1);
assert.deepEqual(providers.models.getModels("dynamic").map((m) => m.id), ["dyn-1", "dyn-2"]);
assert.equal(providers.isAddedByHand("dynamic", "dyn-2"), false, "the refreshed catalog's own entry took its place");
assert.equal(JSON.parse(readFileSync(join(home, "added-models.json"), "utf8")).dynamic, undefined);
assert.ok(JSON.parse(readFileSync(join(home, "model-catalogs.json"), "utf8")).dynamic.models.some((m: { id: string }) => m.id === "dyn-2"));
listing = await providers.askProvider("dynamic");
assert.deepEqual([listing.refreshed, listing.asked, listing.catalogCount, fetched], [true, null, 2, 2]);
// The next start has the list at once, from the store, before asking again.
providers = open();
await credentials.delete("dynamic");
await providers.refreshCatalogs();
assert.equal(fetched, 2, "no credential stored: not asked");
assert.deepEqual(providers.models.getModels("dynamic").map((m) => m.id), ["dyn-1", "dyn-2"]);
step("the catalogs the library refreshes itself are refreshed at start and on asking, and kept for the next start");

try {
	const settings: { hiddenModels: Record<string, string[]> } = { hiddenModels: { bulk: ["bulk-1"] } };
	const lines: string[] = [];
	const setup = () => {
		const p = new Providers(home, credentials, () => "device", {
			builtins: standIns,
			log: (...parts) => lines.push(parts.join(" ")),
			hideNewModels: (id, ids) => { settings.hiddenModels[id] = [...new Set([...settings.hiddenModels[id] ?? [], ...ids])]; },
		});
		wireDefaultModel({ providers: p, settings, host: {} as never, saveSettings: () => {}, log: () => {}, followersChanged: () => {} });
		return p;
	};
	const row = async (id: string) => (await providers.listModels()).find((model) => model.id === id);
	const resultOf = (result: RefreshResult, id: string) => result.providers.find((p) => p.id === id)!;
	const noSecrets = (value: unknown) => {
		const serialized = JSON.stringify(value);
		for (const secret of [refreshKey, refreshHeader, "x-private-proof", echoedKey, "service.invalid", "/private", "no-peeking", "hidden-cursor", "/bulk/v1/models", "client_version"]) assert.ok(!serialized.includes(secret), `refresh leaked ${secret}`);
	};
	providers = setup();
	await credentials.modify("bulk", async () => ({ type: "api_key", key: refreshKey }));
	await credentials.modify("anthropic", async () => ({ type: "api_key", key: "anthropic-fixture-key" }));
	await credentials.modify("dynamic", async () => ({ type: "api_key", key: "dyn-key" }));
	codexReply = "list";
	bulk = [{ id: "bulk-2", name: "Named by Bulk" }, { id: "unfamiliar-1", name: "Unfamiliar" }];
	asked.length = 0;
	const inFlight = providers.refresh();
	assert.equal(providers.refresh({ id: "anthropic" }), inFlight, "even a request for one provider joins the same round");
	const first = await inFlight;
	assert.equal(asked.filter((a) => a.path === "/bulk/v1/models").length, 1);
	assert.equal(asked.filter((a) => a.path.startsWith(codexPath)).length, 1);
	assert.equal(fetched, 3);
	assert.deepEqual(resultOf(first, "dynamic"), { id: "dynamic", name: "Dynamic", asked: null, outcome: "same", added: [], unplaced: [] });
	assert.deepEqual(resultOf(first, "github-copilot"), { id: "github-copilot", name: "GitHub Copilot", asked: null, outcome: "cannot", added: [], unplaced: [], why: "GitHub Copilot lists its models only to its own apps, so pi² cannot ask it which models you can use." });
	assert.deepEqual(resultOf(first, "bulk"), { id: "bulk", name: "Bulk", asked: origin, outcome: "new", added: [{ id: "bulk-2", name: "Named by Bulk" }], unplaced: [{ id: "unfamiliar-1", name: "Unfamiliar" }] });
	assert.equal(resultOf(first, "local"), undefined);
	assert.equal(resultOf(first, "demo"), undefined);
	assert.equal(providers.models.getModel("bulk", "unfamiliar-1"), undefined);
	assert.deepEqual(await row("claude-opus-6"), { provider: "anthropic", providerName: "Anthropic", id: "claude-opus-6", name: "Claude Opus 6", contextWindow: 1_000_000, vision: true, thinkingLevels: ["off", "low", "high", "max"], found: "refresh", new: true });
	const sol = providers.models.getModel("openai-codex", "gpt-6.2-sol")!;
	assert.deepEqual([sol.maxTokens, sol.api, sol.baseUrl, sol.cost.input], [64_000, "openai-codex-responses", `${origin}/backend-api`, 0]);
	assert.deepEqual((await providersEvent()).models.filter((m) => ["claude-opus-6", "gpt-6.2-sol", "bulk-2"].includes(m.id)).map((m) => [m.id, m.hidden, m.new]), [["gpt-6.2-sol", false, true], ["claude-opus-6", true, true], ["bulk-2", true, true]]);
	assert.deepEqual(settings.hiddenModels.bulk, ["bulk-1", "bulk-2"]);
	settings.hiddenModels["openai-codex"] = ["gpt-6.2-sol"]; // Unticked by the person.
	const unplacedOnly = resultOf(await providers.refresh({ id: "openai-codex" }), "openai-codex");
	assert.deepEqual([unplacedOnly.outcome, unplacedOnly.added, unplacedOnly.unplaced], ["new", [], [{ id: "gpt-6.3-astra", name: "GPT-6.3 Astra" }]]);
	assert.equal((await providersEvent()).models.find((m) => m.id === "gpt-6.2-sol")?.hidden, true);
	step("one round answers with its origin, adds only a known family, and ticks only subscription models");

	const before = await row("bulk-2");
	bulk = "fail";
	opusReply = "gone";
	const failedRound = await providers.refresh();
	const failed = resultOf(failedRound, "bulk");
	assert.deepEqual({ ...failed, why: undefined }, { id: "bulk", name: "Bulk", asked: origin, outcome: "failed", added: [], unplaced: [], why: undefined });
	assert.match(failed.why!, /^Bulk answered 403: Subscription required\./);
	assert.equal(resultOf(failedRound, "anthropic").outcome, "same");
	assert.deepEqual(await row("bulk-2"), before);
	const event = await providersEvent();
	const failedInfo = event.providers.find((p) => p.id === "bulk")!;
	assert.deepEqual([failedInfo.refreshedAt, failedInfo.refreshFailed], [failedRound.at, failed.why]);
	noSecrets([first, failedRound, event, lines]);
	assert.equal((await row("claude-opus-6"))?.unlisted, true);
	assert.equal((await row("claude-opus-6"))?.hidden, true);
	assert.ok(providers.models.getModel("anthropic", "claude-opus-6"), "unlisted models still work for existing conversations");
	opusReply = "partial";
	assert.equal(resultOf(await providers.refresh({ id: "anthropic" }), "anthropic").outcome, "failed");
	assert.equal((await row("claude-opus-6"))?.unlisted, true);
	opusReply = "list";
	settings.hiddenModels.anthropic = []; // Ticked by the person.
	const reappeared = await providers.refresh({ id: "anthropic" });
	assert.deepEqual(reappeared.providers, [{ id: "anthropic", name: "Anthropic", asked: origin, outcome: "same", added: [], unplaced: [] }]);
	assert.equal((await row("claude-opus-6"))?.unlisted, undefined);
	assert.equal((await providersEvent()).models.find((m) => m.id === "claude-opus-6")?.hidden, false);
	assert.equal((await providers.listProviders()).find((p) => p.id === "anthropic")?.refreshFailed, undefined);
	step("a refusal leaves its own models alone and does not stop other providers from refreshing");

	bulk = Array.from({ length: 503 }, (_, index) => ({ id: `bulk-${index + 3}` }));
	const limited = resultOf(await providers.refresh({ id: "bulk" }), "bulk");
	assert.equal(limited.added.length, 500);
	assert.equal(limited.leftOut, 3);
	assert.equal((await providers.listModels()).filter((m) => m.provider === "bulk" && m.found === "refresh").length, 501);
	assert.equal((await row("bulk-2"))?.unlisted, true);
	providers.removeModel("bulk", "bulk-2");
	assert.equal(await row("bulk-2"), undefined);
	bulk = "fail";

	const endpoint = await providers.saveEndpoint({ name: "Endpoint", baseUrl: `${origin}/endpoint/v1`, api: "openai-completions", models: [{ id: "already" }], key: "endpoint-fixture-key" });
	const keyless = await providers.saveEndpoint({ name: "Keyless", baseUrl: `${origin}/keyless/v1`, api: "openai-completions", models: [{ id: "already-keyless" }] });
	asked.length = 0;
	assert.deepEqual(resultOf(await providers.refresh({ id: endpoint.id }), endpoint.id), { id: endpoint.id, name: "Endpoint", asked: origin, outcome: "new", added: [{ id: "endpoint-fresh", name: "Fresh Endpoint" }], unplaced: [] });
	assert.deepEqual(asked.map((a) => [a.path, a.headers.authorization, a.headers["x-api-key"]]), [["/endpoint/v1/models", "Bearer endpoint-fixture-key", "endpoint-fixture-key"]]);
	assert.deepEqual(settings.hiddenModels[endpoint.id], ["endpoint-fresh"]);
	assert.equal(resultOf(await providers.refresh({ id: keyless.id }), keyless.id).outcome, "same");
	assert.equal(asked[1]!.headers.authorization, undefined);
	providers = setup();
	assert.deepEqual(await row("endpoint-fresh"), { provider: endpoint.id, providerName: "Endpoint", id: "endpoint-fresh", name: "Fresh Endpoint", vision: true, contextWindow: 4000, thinkingLevels: ["off", "high"], found: "refresh", new: true });
	assert.equal(providers.models.getModel(endpoint.id, "endpoint-fresh")?.maxTokens, 500);
	providers.seen(endpoint.id);
	assert.equal((await row("endpoint-fresh"))?.new, undefined);
	endpointModels = [];
	assert.equal(resultOf(await providers.refresh({ id: endpoint.id }), endpoint.id).outcome, "same");
	assert.equal((await row("endpoint-fresh"))?.unlisted, true);
	assert.equal((await row("already"))?.unlisted, undefined);
	providers.removeModel(endpoint.id, "endpoint-fresh");
	assert.equal(await row("endpoint-fresh"), undefined);
	step("a round adds at most 500 per provider; a custom endpoint keeps its own additions and honors an empty list");

	const day = 86_400_000;
	let now = 0;
	let timer: { wake: () => void; due: number } | undefined;
	let scheduled: () => void = () => {};
	const nextTimer = () => new Promise<void>((resolve, reject) => {
		const timeout = setTimeout(() => reject(new Error("The next daily timer was not scheduled")), 5000);
		scheduled = () => { clearTimeout(timeout); resolve(); };
	});
	const log: string[] = [];
	let rounds = 0;
	process.env.PI2_TEST_MODELLISTS_KEY = "environment-fixture-key";
	asked.length = 0;
	const started = nextTimer();
	const stop = startDailyRefresh(providers, {
		clock: () => now,
		setTimer: (wake, delay) => {
			assert.equal(timer, undefined, "only one timer at a time");
			const entry = { wake, due: now + delay };
			timer = entry;
			scheduled();
			return () => { if (timer === entry) timer = undefined; };
		},
		log: (line) => log.push(line),
		onRefreshed: () => { rounds++; },
	});
	try {
		await started;
		const advance = async (by: number) => {
			now += by;
			assert.ok(timer && timer.due <= now);
			const { wake } = timer;
			timer = undefined;
			const completed = nextTimer();
			wake();
			await completed;
		};
		assert.equal(rounds, 1);
		assert.equal(timer?.due, day);
		await advance(day);
		assert.equal(rounds, 2);
		await advance(3 * day);
		assert.equal(rounds, 3);
		assert.equal(timer?.due, now + day);
		assert.equal(asked.filter((a) => a.path === "/bulk/v1/models").length, 3);
		assert.equal(asked.some((a) => a.path === "/env/v1/models" || a.path === "/keyless/v1/models"), false);
		assert.equal(log.filter((line) => line.startsWith("refreshing bulk's list")).length, 3);
		assert.ok(log.some((line) => line.includes(failed.why!)));
		noSecrets(log);
		stop();
		assert.equal(timer, undefined);
		const manual = await providers.refresh({ id: "env" });
		assert.equal(resultOf(manual, "env").outcome, "new", "an environment-only key is used when asked by the person");
		assert.equal(asked.at(-1)?.headers.authorization, "Bearer environment-fixture-key");
	} finally {
		stop();
		delete process.env.PI2_TEST_MODELLISTS_KEY;
	}
	step("the daily round starts once, runs when due after sleep, stops cleanly, and uses stored credentials only");
} finally {
	standIn.close();
}
