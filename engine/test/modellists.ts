// Asking a provider which models a key or sign-in can use, and refreshing the catalogs the library refreshes itself
// (#259): src/modellists.ts and src/providers.ts against stand-in providers whose addresses are a stand-in server on
// 127.0.0.1, answering as ChatGPT's Codex service, Anthropic, OpenAI and Google answer. No real provider is called.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Api, createModels, type CreateModelsOptions, createProvider, type Credential, type CredentialStore, getSupportedThinkingLevels, InMemoryCredentialStore, type Model } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { restoreBackup } from "../src/backup.ts";
import { providersEvent, wireDefaultModel } from "../src/defaultmodel.ts";
import { noticingRefusals } from "../src/limitwait.ts";
import { CODEX_CLIENT_VERSION, listerFor, listingFailure } from "../src/modellists.ts";
import { startDailyRefresh } from "../src/modelrefresh.ts";
import { transportFailureOf } from "../src/networkwait.ts";
import { Providers, type RefreshResult, restoredEndpoints } from "../src/providers.ts";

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
let bulk: unknown[] | "fail" | "escaped-fail" | "nested-fail" = [];
let prefixError = false;
let bulkMore = false;
let codexOnlyAstra = false;
let codexFallback = [{ slug: "fallback-model" }];
let codexExtra: { slug: string; display_name?: string }[] = [];
let endpointMore = false;
let dynamicError = false;
let dynamicId = "dyn-2";
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}
const gate = () => ({ started: deferred<void>(), release: deferred<void>() });
let keyWrite: ReturnType<typeof gate> | undefined;
let keyWriteError: Error | undefined;
let failBeforeReplacingKey = false;
let endpointRefusal: string | undefined;
let held: (ReturnType<typeof gate> & { path: string }) | undefined;
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
let optionsModels: unknown[] = [];
let endpointModels: unknown[] = [{ id: "already" }, { id: "endpoint-fresh", name: "Fresh Endpoint", context_length: 4000, max_tokens: 500, vision: true, thinking_levels: ["off", "high"] }];
let opusReply: "list" | "gone" | "partial" = "list";
const pageSecret = "opaque-page-witness+cursor";
const pathSecret = "opaqueLongListingPathWitness";
const querySecret = "opaque-listing-query+witness";
const oddWords = "First\u202e word\nsecond\u0007 word";
const echoed = `${pathSecret} ${querySecret} ${pageSecret} ${oddWords}`;
let checkPaging: "ok" | "fail" | undefined;
let checkAddress: "ok" | "fail" = "ok";
let googleExtra = false;
const encodedSegment = "%71%72%73%74%75%76%7a";
const configurableBase = `/${encodedSegment}/custom`;
const json = (response: import("node:http").ServerResponse, status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const standIn = createServer((request, response) => {
	const path = request.url ?? "";
	asked.push({ path, headers: request.headers });
	const pause = held;
	if (pause?.path === path) {
		pause.started.resolve();
		void pause.release.promise.then(() => respond(path, request, response));
	} else respond(path, request, response);
});
function respond(path: string, request: IncomingMessage, response: ServerResponse) {
	if (path.startsWith(codexPath)) {
		const version = path.slice(codexPath.length);
		if (version !== CODEX_CLIENT_VERSION) {
			if (codexReply === "refuse-ceiling" || codexReply === "refuse-both") return json(response, 400, { error: { message: "Unrecognized client version" } });
			if (codexReply === "not-json") return response.writeHead(200, { "content-type": "text/plain" }).end("No list here");
			if (codexReply === "no-models") return json(response, 200, {});
		} else if (codexReply === "refuse-both") {
			return json(response, 403, { error: { message: "This account cannot list models" } });
		} else if (codexReply !== "list") {
			return json(response, 200, { models: codexFallback });
		}
		if (codexOnlyAstra) return json(response, 200, { models: [astra] });
		return json(response, 200, {
			models: [
				...codexExtra,
				{ slug: "gpt-6.1-sol", display_name: "GPT-6.1 Sol", visibility: "list" },
				{ slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", context_window: 600_000, input_modalities: ["text", "image"], supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }], visibility: "list" },
				{ slug: "codex-internal", display_name: "Internal", visibility: "hide" },
				...(version.localeCompare(astra.minimal_client_version, "en", { numeric: true }) >= 0 ? [astra] : []),
			],
		});
	}
	if (path.startsWith("/short-gate/v1/models?")) {
		const query = new URL(path, "http://127.0.0.1").searchParams;
		assert.equal(query.get("limit"), "1000");
		return json(response, 403, { error: { message: "Stand-in provider refused" } });
	}
	if (path.startsWith(`${configurableBase}/v1/models?`)) {
		const url = new URL(path, "http://127.0.0.1");
		assert.equal(url.searchParams.get("track"), querySecret);
		assert.equal(url.searchParams.get("limit"), "1000");
		if (!url.searchParams.has("after_id")) return json(response, 200, { data: [], has_more: true, last_id: pageSecret });
		assert.equal(url.searchParams.get("after_id"), pageSecret);
		return json(response, 403, { error: { message: `Echo ${encodedSegment.toUpperCase()} qrstuvz ${querySecret} ${pageSecret}` } });
	}
	if (path === "/anthropic/v1/models?limit=1000" && checkPaging !== undefined)
		return json(response, 200, { data: [{ id: "claude-opus-96", display_name: `Advance ${pageSecret} ${oddWords}` }], has_more: true, last_id: pageSecret });
	if (path === `/anthropic/v1/models?limit=1000&after_id=${encodeURIComponent(pageSecret)}`) {
		if (checkPaging === "fail") return json(response, 403, { error: { message: `Refused ${pageSecret} ${oddWords}` } });
		return json(response, 200, { data: [{ id: `claude-opus-${pageSecret}` }, { id: "claude-opus-9\u2066" }] });
	}
	if (path === `/${pathSecret}/models?track=${encodeURIComponent(querySecret)}`) {
		const words = echoed.replace(` ${pageSecret}`, "");
		if (checkAddress === "fail") return json(response, 403, { error: { message: words } });
		return json(response, 200, { data: [{ id: "new-safe", name: words }, { id: "", name: "Not an ID" }, ...[pathSecret, querySecret, "line\nbreak", "bi\u202edi"].map((id) => ({ id }))] });
	}
	if (path === "/anthropic/v1/models?limit=1000") {
		if (opusReply === "gone") return json(response, 200, { data: [] });
		if (opusReply === "partial") return json(response, 200, { data: [], has_more: true });
		return json(response, 200, {
			data: [
				{ type: "model", id: "claude-opus-6", display_name: "Claude Opus 6", max_input_tokens: 1_000_000, max_tokens: 128_000, capabilities: { image_input: { supported: true }, thinking: { supported: true }, effort: { low: { supported: true }, high: { supported: true }, max: { supported: true } } }, lifecycle: "active" },
				{ type: "model", id: "claude-opus-1", display_name: "Claude Opus 1", lifecycle: "retired" },
				{ type: "not-a-model", id: "claude-opus-99" },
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
				...(googleExtra ? [{ name: `models/${echoedKey}`, supportedGenerationMethods: ["generateContent"] }] : []),
			],
		});
	}
	if (path === "/bulk/v1/models") {
		if (bulk === "fail") return json(response, 403, { error: { message: `Subscription required. x-private-proof: ${request.headers["x-private-proof"]}; key ${refreshKey}; ${echoedKey}; https://service.invalid/private?access=no-peeking; /models?cursor=hidden-cursor` } });
		if (bulk === "escaped-fail") {
			const message = JSON.stringify({ error: { message: `${"word ".repeat(prefixError ? 44 : 46)}${refreshKey}` } }).replace(refreshKey, `\\u006f${refreshKey.slice(1)}`);
			return response.writeHead(403, { "content-type": "application/json" }).end(prefixError ? `Error: ${message}` : message);
		}
		if (bulk === "nested-fail") {
			const nested = JSON.stringify({ message: `${"word ".repeat(46)}${refreshKey}` }).replace(refreshKey, `\\u006f${refreshKey.slice(1)}`);
			return json(response, 403, { error: { message: nested } });
		}
		return json(response, 200, { data: bulk, has_more: bulkMore });
	}
	if (path === "/env/v1/models") return json(response, 200, { data: [{ id: "env-2" }] });
	if (path === "/endpoint/v1/models" || path.startsWith("/endpoint/v1/models?rebuild=") || path === "/endpoint-edited/v1/models" || path === "/reused/v1/models") {
		if (endpointRefusal !== undefined) return json(response, 403, { error: { message: endpointRefusal } });
		return json(response, 200, { models: endpointModels, has_more: endpointMore });
	}
	if (path === "/keyless/v1/models") return json(response, 200, { data: [] });
	if (path === "/options/v1/models") return json(response, 200, { data: optionsModels });
	if (path === "/refuse/v1/models") return json(response, 401, { error: { message: "Incorrect API key provided: sk-abcdefghijklmnopqrstuvwxyz123456.", type: "invalid_request_error" } });
	const probed = /^\/probe-redirect-(\d{3})\/v1\/models$/.exec(path);
	// Another origin that is this same server, so that a redirect followed would be seen here.
	if (probed !== null) return response.writeHead(Number(probed[1]), { location: `${origin.replace("127.0.0.1", "localhost")}/redirect-taken/v1/models?track=${querySecret}` }).end();
	if (path.startsWith("/redirect-taken/")) return json(response, 200, { data: [{ id: "taken" }] });
	if (path === "/probe-refuse/v1/models") return response.writeHead(403, `Refused ${request.headers["x-api-key"]}`).end(`Refused ${request.headers["x-api-key"]}`);
	if (path === "/redirect/v1/models") return response.writeHead(302, { location: "http://elsewhere.invalid/v1/models" }).end();
	json(response, 404, { error: { message: `No route ${path}` } });
}
await new Promise<void>((resolve) => standIn.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(standIn.address() as { port: number }).port}`;

function chat(id: string, api: string, baseUrl: string, extra: Partial<Model<Api>> = {}): Model<Api> {
	return { id, name: id, api, provider: "", baseUrl, reasoning: true, input: ["text", "image"], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextWindow: 272_000, maxTokens: 64_000, ...extra } as Model<Api>;
}
const oauth = { name: "Sign-in", isSubscription: true, login: async () => Promise.reject(new Error("not in a test")), refresh: async (c: { access: string; refresh: string }) => ({ ...c, access: `${c.access}-renewed`, refresh: `${c.refresh}-renewed`, expires: Date.now() + 3_600_000, type: "oauth" }), toAuth: async (c: { access: string }) => ({ apiKey: c.access }) };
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
	add("bulk", "Bulk", { apiKey: { name: "Bulk key", resolve: async ({ credential }: { credential?: { key?: string } }) => credential?.key ? { auth: { apiKey: credential.key, headers: { "x-private-proof": refreshHeader } } } : undefined } }, [chat("bulk-1", "openai-responses", `${origin}/bulk/v1`, { name: "Bulk 1 opaque-generated-name-witness" })]);
	add("env", "Environment", { apiKey: { name: "Environment key", resolve: async () => process.env.PI2_TEST_MODELLISTS_KEY ? { auth: { apiKey: process.env.PI2_TEST_MODELLISTS_KEY } } : undefined } }, [chat("env-1", "openai-responses", `${origin}/env/v1`)]);
	// A provider whose catalog the library refreshes itself, as pi-ai's Radius is.
	add("dynamic", "Dynamic", { apiKey: keyAuth("Dynamic API key"), oauth: { ...oauth, toAuth: async () => { throw new Error("Library-only listings must not resolve this auth separately"); } } }, [chat("dyn-1", "pi-messages", `${origin}/dynamic`)], {
		fetchModels: async () => {
			fetched++;
			if (dynamicError) throw new Error("opaque-library-error with an already shortened creden…");
			return [{ ...chat(dynamicId, "pi-messages", `${origin}/dynamic`), provider: "dynamic" }];
		},
	});
	return models;
}

const reusedId = "custom-reused-endpoint";
let failDeletingReusedKey = false;
const credentials = new class extends InMemoryCredentialStore {
	override async delete(...args: Parameters<InMemoryCredentialStore["delete"]>) {
		if (args[0] === reusedId && failDeletingReusedKey) throw new Error("fixture key removal failed");
		return super.delete(...args);
	}

	override async modify(...args: Parameters<InMemoryCredentialStore["modify"]>) {
		const pending = keyWrite;
		if (args[0] === "custom-endpoint" && pending !== undefined) {
			pending.started.resolve();
			await pending.release.promise;
		}
		if (args[0] === "custom-endpoint" && failBeforeReplacingKey && keyWriteError !== undefined) throw keyWriteError;
		const result = await super.modify(...args);
		if (args[0] === "custom-endpoint" && keyWriteError !== undefined) throw keyWriteError;
		return result;
	}
}();
const open = () => new Providers(home, credentials, () => "device", { builtins: standIns });
let providers = open();
/** A model request as a conversation makes one (#1745): what it ended with, and where it went with which key, if anywhere. */
const run = async (target: Providers, provider: string, id: string) => {
	const before = asked.length;
	const answer = await target.models.complete(target.models.getModel(provider, id)!, { messages: [{ role: "user", content: "fixture", timestamp: 0 }] });
	return { error: answer.errorMessage ?? "", sent: asked.slice(before).filter((a) => !a.path.endsWith("/models")).map((a) => [a.path, a.headers.authorization]) };
};
const unconfirmedKey = /pi² could not save this endpoint's key\. Save the endpoint with its key again\./;
const moveNeedsKey = "Enter this endpoint's key again: its address or API style would change, and pi² sends a key only to the address and API style it was saved with. Nothing was saved. If the server needs no key, remove this endpoint and add it again without one.";
const keyAlone = "An endpoint's key is saved together with its address and API style. Enter it on the Mac with Edit… on the endpoint's row, in Settings › Providers.";
/** The key stored under an id, without what an endpoint's says it is for (#1747). */
const keyIn = async (store: CredentialStore, id: string) => {
	const stored = await store.read(id);
	return stored?.type === "api_key" ? stored.key : undefined;
};
const unmatchedKeyWhy = "The key pi² keeps for this endpoint was not saved with the endpoint as it is now, so nothing was sent. Enter its key again on the Mac, in Settings › Providers. If the server needs no key, remove this endpoint and add it again without one.";
const restoredKeyWhy = "This endpoint was restored from a backup, so pi² holds back the key kept for it. Enter its key again on the Mac, in Settings › Providers.";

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
assert.deepEqual(listing.models.map((m) => [m.id, m.known]), [["claude-opus-6", false], ["claude-opus-5-5", true]], "retired models and entries explicitly not of type model are omitted");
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
	const setup = (endpointSaveWaitMs?: number) => {
		const p = new Providers(home, credentials, () => "device", {
			builtins: standIns,
			endpointSaveWaitMs,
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
		for (const secret of [refreshKey, refreshHeader, "x-private-proof", "acct-1", echoedKey, "service.invalid", "/private", "no-peeking", "hidden-cursor", "/bulk/v1/models", "client_version"]) assert.ok(!serialized.includes(secret), `refresh leaked ${secret}`);
	};
	providers = setup();
	await credentials.modify("bulk", async () => ({ type: "api_key", key: refreshKey }));
	await credentials.modify("anthropic", async () => ({ type: "api_key", key: "anthropic-fixture-key" }));
	await credentials.modify("dynamic", async () => ({ type: "api_key", key: "dyn-key" }));
	codexReply = "list";
	codexOnlyAstra = true;
	const astraRound = await providers.refresh({ id: "openai-codex" });
	assert.deepEqual(resultOf(astraRound, "openai-codex"), { id: "openai-codex", name: "OpenAI Codex", asked: origin, outcome: "new", added: [{ id: astra.slug, name: astra.display_name }], unplaced: [] });
	const astraRow = (await providersEvent()).models.find((m) => m.id === astra.slug)!;
	assert.deepEqual([astraRow.hidden, astraRow.new, astraRow.found, astraRow.thinkingLevels], [false, true, "refresh", ["off", "high"]]);
	assert.equal(providers.draftModel("openai-codex", astra.slug).basedOn, "gpt-6.1-sol");
	codexOnlyAstra = false;
	bulk = [{ id: "bulk-2", name: "Named by Bulk" }, { id: astra.slug, name: astra.display_name }];
	asked.length = 0;
	const inFlight = providers.refresh();
	assert.equal(providers.refresh({ id: "anthropic" }), inFlight, "even a request for one provider joins the same round");
	const first = await inFlight;
	assert.equal(asked.filter((a) => a.path === "/bulk/v1/models").length, 1);
	assert.equal(asked.filter((a) => a.path.startsWith(codexPath)).length, 1);
	assert.equal(fetched, 3);
	assert.deepEqual(resultOf(first, "dynamic"), { id: "dynamic", name: "Dynamic", asked: null, outcome: "same", added: [], unplaced: [] });
	assert.deepEqual(resultOf(first, "github-copilot"), { id: "github-copilot", name: "GitHub Copilot", asked: null, outcome: "cannot", added: [], unplaced: [], why: "GitHub Copilot lists its models only to its own apps, so pi² cannot ask it which models you can use." });
	assert.deepEqual(resultOf(first, "bulk"), { id: "bulk", name: "Bulk", asked: origin, outcome: "new", added: [{ id: "bulk-2", name: "Named by Bulk" }], unplaced: [{ id: astra.slug, name: astra.display_name }] });
	assert.equal(resultOf(first, "local"), undefined);
	assert.equal(resultOf(first, "demo"), undefined);
	assert.equal(providers.models.getModel("bulk", astra.slug), undefined);
	assert.deepEqual(await row("claude-opus-6"), { provider: "anthropic", providerName: "Anthropic", id: "claude-opus-6", name: "Claude Opus 6", contextWindow: 1_000_000, vision: true, thinkingLevels: ["off", "low", "high", "max"], found: "refresh", new: true });
	const sol = providers.models.getModel("openai-codex", "gpt-6.2-sol")!;
	assert.deepEqual([sol.maxTokens, sol.api, sol.baseUrl, sol.cost.input], [64_000, "openai-codex-responses", `${origin}/backend-api`, 0]);
	assert.deepEqual((await providersEvent()).models.filter((m) => ["claude-opus-6", "gpt-6.2-sol", "bulk-2"].includes(m.id)).map((m) => [m.id, m.hidden, m.new]), [["gpt-6.2-sol", false, true], ["claude-opus-6", true, true], ["bulk-2", true, true]]);
	assert.deepEqual(settings.hiddenModels.bulk, ["bulk-1", "bulk-2"]);
	settings.hiddenModels["openai-codex"] = ["gpt-6.2-sol"]; // Unticked by the person.
	const unplacedOnly = resultOf(await providers.refresh({ id: "bulk" }), "bulk");
	assert.deepEqual([unplacedOnly.outcome, unplacedOnly.added, unplacedOnly.unplaced], ["new", [], [{ id: astra.slug, name: astra.display_name }]]);
	assert.equal((await providersEvent()).models.find((m) => m.id === "gpt-6.2-sol")?.hidden, true);
	step("subscription additions can use the nearest family; the same id needs a known family on an API key");

	// A fallback may add a model, but cannot retire (or restore) another one.
	codexReply = "refuse-ceiling";
	codexFallback = [{ slug: "gpt-6.4-sol" }];
	assert.deepEqual(resultOf(await providers.refresh({ id: "openai-codex" }), "openai-codex").added, [{ id: "gpt-6.4-sol", name: "gpt-6.4-sol" }]);
	assert.equal((await row(astra.slug))?.unlisted, undefined);
	codexReply = "list";
	codexExtra = [{ slug: "acct-1-private-model" }, { slug: "codex-clean", display_name: "Codex named acct-1 for the test" }];
	const cleanCodex = await providers.refresh({ id: "openai-codex" });
	assert.deepEqual(resultOf(cleanCodex, "openai-codex").added, [{ id: "codex-clean", name: "Codex named [hidden] for the test" }]);
	assert.equal((await row("gpt-6.4-sol"))?.unlisted, true);
	codexExtra = [];
	codexReply = "refuse-ceiling";
	await providers.refresh({ id: "openai-codex" });
	assert.equal((await row("gpt-6.4-sol"))?.unlisted, true, "a fallback cannot clear an absence mark either");
	codexReply = "list";
	codexFallback = [{ slug: "fallback-model" }];
	bulk = [{ id: `bulk-${refreshKey}` }, { id: `bulk-${refreshHeader}` }, { id: "bulk-2" }, { id: "bulk-990", name: `Echoed ${refreshKey} and ${refreshHeader}` }];
	const cleanBulk = await providers.refresh({ id: "bulk" });
	assert.deepEqual(resultOf(cleanBulk, "bulk").added, [{ id: "bulk-990", name: "Echoed [hidden] and [hidden]" }]);
	assert.deepEqual(resultOf(cleanBulk, "bulk").unplaced, []);
	noSecrets([cleanCodex, cleanBulk, await providersEvent(), JSON.parse(readFileSync(join(home, "added-models.json"), "utf8"))]);
	providers.removeModel("bulk", "bulk-990");
	bulk = "escaped-fail";
	for (prefixError of [false, true]) {
		const decodedError = resultOf(await providers.refresh({ id: "bulk" }), "bulk").why!;
		assert.match(decodedError, /\[hidden\]/);
		assert.doesNotMatch(decodedError, /opaque|fixture-secret/);
	}
	await credentials.modify("google", async () => ({ type: "api_key", key: "models/gemini-9-pro" }));
	providers.removeModel("google", "gemini-9-pro");
	assert.deepEqual(resultOf(await providers.refresh({ id: "google" }), "google").added, [], "scrub the raw id before dropping the Google models/ prefix");
	await credentials.delete("google");
	bulk = [{ id: "bulk-990", name: `{"message":"\\u0070${refreshHeader.slice(1)}"}\u0001` }];
	const literalName = await providers.refresh({ id: "bulk" });
	assert.deepEqual(resultOf(literalName, "bulk").added, [{ id: "bulk-990", name: '{"message":"[hidden]"}' }]);
	bulk = "nested-fail";
	const checked = deferred<RefreshResult>();
	const nestedLogs: string[] = [];
	const stopNested = startDailyRefresh({ refreshStored: (signal) => providers.refresh({ id: "bulk" }, signal) }, {
		log: (line) => nestedLogs.push(line), onRefreshed: checked.resolve,
	});
	try {
		const nestedRefusal = await checked.promise;
		assert.match(resultOf(nestedRefusal, "bulk").why!, /\[hidden\]/);
		const output = JSON.stringify([literalName, nestedRefusal, await providersEvent(), nestedLogs, JSON.parse(readFileSync(join(home, "added-models.json"), "utf8"))]);
		for (const secret of [refreshKey, refreshHeader]) {
			for (let i = 0; i + 8 <= secret.length; i++) assert.ok(!output.includes(secret.slice(i, i + 8)), "a decoded secret fragment was published or saved");
		}
	} finally { stopNested(); }
	providers.removeModel("bulk", "bulk-990");
	step("the request's actual header values are scrubbed from decoded errors and from result, event and saved models");

	const before = await row("bulk-2");
	bulkMore = true;
	bulk = [{ id: "bulk-991" }];
	assert.equal(resultOf(await providers.refresh({ id: "bulk" }), "bulk").added[0]?.id, "bulk-991");
	assert.deepEqual(await row("bulk-2"), before, "a partial page adds rows but cannot retire a still-listed model");
	providers.removeModel("bulk", "bulk-991");
	bulkMore = false;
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

	await credentials.modify("dynamic", async () => ({ type: "oauth", access: "dynamic-access", refresh: "dynamic-renewal", expires: Date.now() + 3_600_000 }));
	assert.equal(resultOf(await providers.refresh({ id: "dynamic" }), "dynamic").outcome, "same", "a library-only refresh does not derive request auth eagerly");
	dynamicError = true;
	assert.equal(resultOf(await providers.refresh({ id: "dynamic" }), "dynamic").why, "pi² could not refresh its list of models.");
	assert.equal((await providersEvent()).providers.find((p) => p.id === "dynamic")?.refreshFailed, "pi² could not refresh its list of models.");
	dynamicError = false;
	await providers.addModel({ provider: "dynamic", id: "dyn-3", basedOn: "dyn-1", contextWindow: 200, maxTokens: 100, vision: false, thinkingLevels: [] });
	const addedFile = join(home, "added-models.json");
	const savedAdded = readFileSync(addedFile, "utf8");
	dynamicId = "dyn-3";
	mkdirSync(`${addedFile}.new`);
	try {
		await assert.rejects(providers.askProvider("dynamic"));
		assert.equal(readFileSync(addedFile, "utf8"), savedAdded);
	} finally {
		rmSync(`${addedFile}.new`, { recursive: true });
	}
	assert.deepEqual(providers.giveWay(), [{ provider: "dynamic", id: "dyn-3" }], "a failed takeover write retains the row in memory for retry");
	step("library-only listing does not resolve auth eagerly or publish library errors; a failed takeover can be retried");

	bulk = [{ id: "bulk-992" }];
	const oldKey = { path: "/bulk/v1/models", ...gate() };
	held = oldKey;
	const staleKey = providers.refresh({ id: "bulk" });
	try {
		await oldKey.started.promise;
		await credentials.modify("bulk", async () => ({ type: "api_key", key: "replacement-fixture-key" }));
	} finally { held = undefined; oldKey.release.resolve(); }
	assert.deepEqual((await staleKey).providers, []);
	assert.deepEqual(await row("bulk-2"), before);
	assert.equal(await row("bulk-992"), undefined);
	await credentials.modify("bulk", async () => ({ type: "api_key", key: refreshKey }));
	const oldSignIn = { path: `${codexPath}999.0.0`, ...gate() };
	codexExtra = [{ slug: "another-family" }];
	held = oldSignIn;
	const staleSignIn = providers.refresh({ id: "openai-codex" });
	try {
		await oldSignIn.started.promise;
		await providers.logout("openai-codex");
	} finally { held = undefined; oldSignIn.release.resolve(); }
	assert.deepEqual((await staleSignIn).providers, []);
	await credentials.modify("openai-codex", async () => ({ type: "oauth", access: token, refresh: "r", expires: Date.now() + 3_600_000 }));
	assert.equal(await row("another-family"), undefined);
	const renewal = { path: `${codexPath}999.0.0`, ...gate() };
	held = renewal;
	const renewedSignIn = providers.refresh({ id: "openai-codex" });
	try {
		await renewal.started.promise;
		await credentials.modify("openai-codex", async (current) => current?.type === "oauth" ? { ...current, expires: 0 } : undefined);
		assert.equal((await providers.models.getAuth("openai-codex"))?.auth.apiKey, `${token}-renewed`);
	} finally { held = undefined; renewal.release.resolve(); }
	assert.deepEqual(resultOf(await renewedSignIn, "openai-codex").added, [{ id: "another-family", name: "another-family" }]);
	codexExtra = [];
	step("a changed key or sign-out discards a pending list, while pi-ai renewal of the same sign-in still accepts it");

	bulk = Array.from({ length: 503 }, (_, index) => ({ id: `bulk-${index + 3}` }));
	const limited = resultOf(await providers.refresh({ id: "bulk" }), "bulk");
	assert.equal(limited.added.length, 500);
	assert.equal(limited.leftOut, 3);
	assert.equal((await providers.listModels()).filter((m) => m.provider === "bulk" && m.found === "refresh").length, 501);
	assert.equal((await row("bulk-2"))?.unlisted, true);
	providers.removeModel("bulk", "bulk-2");
	assert.equal(await row("bulk-2"), undefined);
	bulk = "fail";

	bulk = [{ id: "bulk-998" }];
	await credentials.modify("bulk", async () => ({ type: "api_key", key: "opaque-generated-name-witness" }));
	assert.deepEqual(resultOf(await providers.refresh({ id: "bulk" }), "bulk").added, [{ id: "bulk-998", name: "Bulk 998 [hidden]" }]);
	providers.removeModel("bulk", "bulk-998");
	await credentials.modify("bulk", async () => ({ type: "api_key", key: refreshKey }));
	bulk = "fail";
	googleExtra = true;
	await credentials.modify("google", async () => ({ type: "api_key", key: "only-a-fixture" }));
	const google = resultOf(await providers.refresh({ id: "google" }), "google");
	assert.ok(!JSON.stringify(google).includes(echoedKey), "the final Google id cannot be key-shaped");
	googleExtra = false;
	await credentials.delete("google");

	const originalEndpointModels = endpointModels;
	for (const [index, includedHeader] of ["x-api-key", "authorization"].entries()) {
		const key = `fixture+leftside/${includedHeader}/rightside%tail`;
		const encoded = encodeURIComponent(key);
		const scrub = await providers.saveEndpoint({ name: "Scrub Check", baseUrl: `${origin}/endpoint/v1`, api: "openai-completions", models: [{ id: "original" }], key });
		const echo = `Plain ${key} and encoded ${encoded} \\u00e9`;
		endpointModels = [{ id: `scrub-${index}`, name: echo }];
		const result = await providers.refresh({ id: scrub.id });
		assert.deepEqual(resultOf(result, scrub.id).added, [{ id: `scrub-${index}`, name: "Plain [hidden] and encoded [hidden] \\u00e9" }]);
		endpointRefusal = echo;
		const done = deferred<RefreshResult>();
		const logged: string[] = [];
		const stop = startDailyRefresh({ refreshStored: (signal) => providers.refresh({ id: scrub.id }, signal) }, {
			log: (line) => logged.push(line), onRefreshed: done.resolve,
		});
		try {
			const failure = await done.promise;
			assert.equal(resultOf(failure, scrub.id).outcome, "failed");
			assert.equal(logged.length, 1);
			const output = JSON.stringify([result, failure, await providersEvent(), logged, JSON.parse(readFileSync(join(home, "endpoints.json"), "utf8"))]);
			for (const spelling of [key, encoded]) {
				for (let i = 0; i + 8 <= spelling.length; i++) assert.ok(!output.includes(spelling.slice(i, i + 8)), "an overlapping key fragment survived redaction");
			}
		} finally { stop(); endpointRefusal = undefined; await providers.removeEndpoint(scrub.id); }
	}
	const rebuilt = "opaque-left [address] opaque-right";
	const precise = "opaque-fixture+left!right%tail";
	const mask = await providers.saveEndpoint({ name: "Exact Failure Scrub", baseUrl: `${origin}/endpoint/v1?rebuild=${encodeURIComponent(rebuilt)}`, api: "openai-completions", models: [{ id: "original" }], key: precise });
	endpointRefusal = `Alone ${precise}; Bearer ${precise}; opaque-left https://echo.invalid/private opaque-right.`;
	const why = resultOf(await providers.refresh({ id: mask.id }), mask.id).why!;
	assert.match(why, /Alone \[hidden\]; \[hidden\]; \[hidden\]/);
	assert.ok(!why.includes("right%tail") && !why.includes("opaque-right"));
	endpointRefusal = `${"a".repeat(247)} ${precise}`;
	const clipped = resultOf(await providers.refresh({ id: mask.id }), mask.id).why!;
	assert.match(clipped, /a \[hidden\]/, "mask the full value even though its original end lies beyond the clip");
	assert.ok(!clipped.includes("opaque-fixture"));
	endpointRefusal = undefined;
	endpointModels = [{ id: "clip-test", name: `${"a".repeat(299)}🙂` }];
	assert.equal(resultOf(await providers.refresh({ id: mask.id }), mask.id).added[0]?.name, "a".repeat(299));
	await providers.removeEndpoint(mask.id);
	endpointModels = originalEndpointModels;
	step("literal and URL-encoded keys are scrubbed before header names that occur inside them");

	const address = await providers.saveEndpoint({ name: "Address Scrub", baseUrl: `${origin}/${pathSecret}?track=${encodeURIComponent(querySecret)}`, api: "openai-completions", models: [{ id: "original" }] });
	const safeWords = "[hidden] [hidden] First word second word";
	const listedAddress = resultOf(await providers.refresh({ id: address.id }), address.id);
	assert.deepEqual(listedAddress.added, [{ id: "new-safe", name: safeWords }]);
	assert.deepEqual(listedAddress.unplaced, []);
	checkAddress = "fail";
	const addressFailure = resultOf(await providers.refresh({ id: address.id }), address.id);
	assert.ok(addressFailure.why?.includes(safeWords), addressFailure.why ?? "missing address refusal");
	await providers.removeEndpoint(address.id);
	checkPaging = "ok";
	const listedPage = resultOf(await providers.refresh({ id: "anthropic" }), "anthropic");
	assert.deepEqual(listedPage.added, [{ id: "claude-opus-96", name: "Advance [hidden] First word second word" }]);
	assert.deepEqual(listedPage.unplaced, []);
	checkPaging = "fail";
	const pageFailure = resultOf(await providers.refresh({ id: "anthropic" }), "anthropic");
	assert.ok(pageFailure.why?.includes("Refused [hidden] First word second word"), pageFailure.why ?? "missing paging refusal");
	checkPaging = undefined;
	const configured = listerFor("anthropic", "Anthropic", [], "api_key", `${origin}${configurableBase}?track=${encodeURIComponent(querySecret)}#not-a-request`);
	assert.ok(!("cannot" in configured));
	const configuredScrub = { secrets: [] };
	await assert.rejects(configured.list({ apiKey: "only-a-fixture", forRefresh: true, scrub: configuredScrub }, new AbortController().signal), (error: Error) => {
		assert.match(listingFailure(error.message, configuredScrub), /Echo \[hidden\] \[hidden\] \[hidden\] \[hidden\]/);
		return true;
	});
	for (const [query, gated] of [["?code=%7a", true], ["", false], ["?limit=1000", true]] as const) {
		const lister = listerFor("anthropic", "Anthropic", [], "api_key", `${origin}/short-gate${query}`);
		assert.ok(!("cannot" in lister));
		const scrub = { secrets: [] };
		await assert.rejects(lister.list({ apiKey: "only-a-fixture", forRefresh: true, scrub }, new AbortController().signal), (error: Error) => {
			const sentence = listingFailure(error.message, scrub);
			if (gated) assert.equal(sentence, "pi² could not refresh its list of models.", query);
			else assert.match(sentence, /Stand-in provider refused/);
			return true;
		});
	}
	step("a configured short value gates provider text; a constant is exempt only if the base did not carry the pair");
	step("URL components and sent cursors are masked in names and refusals; altered IDs are skipped");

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
	endpointMore = true;
	endpointModels = [{ id: "endpoint-partial" }];
	assert.equal(resultOf(await providers.refresh({ id: endpoint.id }), endpoint.id).added[0]?.id, "endpoint-partial");
	assert.equal((await row("endpoint-fresh"))?.unlisted, undefined);
	providers.removeModel(endpoint.id, "endpoint-partial");
	endpointMore = false;
	endpointModels = [];
	assert.equal(resultOf(await providers.refresh({ id: endpoint.id }), endpoint.id).outcome, "same");
	assert.equal((await row("endpoint-fresh"))?.unlisted, true);
	assert.equal((await row("already"))?.unlisted, undefined);
	const changedEndpoint = {
		...endpoint,
		baseUrl: `${origin}/endpoint-edited/v1`,
		key: "endpoint-new-fixture-key",
		models: [
			{ id: "already", found: "refresh" as const, new: true as const, unlisted: true as const, maxTokens: 7, reasoning: true, thinkingLevels: ["high"] },
			{ id: "endpoint-fresh", name: "Edited endpoint model", contextWindow: 4000, reasoning: true, vision: true, maxTokens: 42, new: true as const, thinkingLevels: ["low"] },
		],
	};
	const endpointFile = join(home, "endpoints.json");
	const savedEndpoints = readFileSync(endpointFile, "utf8");
	mkdirSync(`${endpointFile}.new`);
	try {
		await assert.rejects(providers.saveEndpoint(changedEndpoint));
		assert.equal(readFileSync(endpointFile, "utf8"), savedEndpoints);
		assert.equal(providers.models.getModel(endpoint.id, "endpoint-fresh")?.baseUrl, endpoint.baseUrl);
	} finally { rmSync(`${endpointFile}.new`, { recursive: true }); }
	asked.length = 0;
	const pendingKey = gate();
	keyWrite = pendingKey;
	const save = providers.saveEndpoint(changedEndpoint);
	let duringSave: Promise<RefreshResult>;
	try {
		await pendingKey.started.promise;
		duringSave = providers.refresh({ id: endpoint.id });
		await turn();
		assert.equal(asked.length, 0, "refresh must not ask while the paired config and key are being saved");
		const during = await run(providers, endpoint.id, "already");
		assert.match(during.error, unconfirmedKey);
		assert.equal(asked.length, 0, "nor a model request, to either address with either key");
	} finally { keyWrite = undefined; pendingKey.release.resolve(); }
	const saved = await save;
	await duringSave!;
	assert.deepEqual(asked.map((a) => [a.path, a.headers.authorization]), [["/endpoint-edited/v1/models", "Bearer endpoint-new-fixture-key"]]);
	assert.deepEqual((await run(providers, endpoint.id, "already")).sent, [["/endpoint-edited/v1/chat/completions", "Bearer endpoint-new-fixture-key"]]);
	step("a model request waits for no save: refused while the address and key are saved together, then sent with both");
	assert.deepEqual(saved.models.map((m) => [m.found, m.new, m.unlisted, m.maxTokens, m.thinkingLevels]), [[undefined, undefined, undefined, undefined, undefined], ["refresh", undefined, true, 500, ["off", "high"]]]);
	assert.equal((await row("endpoint-fresh"))?.name, "Edited endpoint model");
	assert.throws(() => providers.removeModel(endpoint.id, "already"), /was not added by hand/);

	const storedEndpoint = () => JSON.parse(readFileSync(endpointFile, "utf8")).find((e: { id: string }) => e.id === endpoint.id);
	const failedPair = { ...changedEndpoint, baseUrl: endpoint.baseUrl, key: "possibly-written-fixture-key" };
	const waitFailed = { id: endpoint.id, name: endpoint.name, asked: null, outcome: "failed", added: [], unplaced: [], why: "The endpoint changed while pi² was asking for its models." };
	const skipped = { ...waitFailed, why: "pi² could not save this endpoint's key. Save the endpoint with its key again." };
	for (failBeforeReplacingKey of [false, true]) {
		await providers.saveEndpoint(changedEndpoint);
		const failure = new Error("credential fixture write failed");
		keyWriteError = failure;
		try {
			await assert.rejects(providers.saveEndpoint(failedPair), (error) => error === failure);
		} finally { keyWriteError = undefined; }
		if (failBeforeReplacingKey) assert.equal(await keyIn(credentials, endpoint.id), changedEndpoint.key);
		assert.equal(providers.models.getModel(endpoint.id, "already")?.baseUrl, endpoint.baseUrl);
		assert.equal(storedEndpoint().baseUrl, endpoint.baseUrl);
		assert.equal(storedEndpoint().keyUnconfirmed, true);
		providers = setup();
		asked.length = 0;
		assert.deepEqual(resultOf(await providers.refreshStored(), endpoint.id), skipped);
		assert.deepEqual((await providers.refresh({ id: endpoint.id })).providers, [skipped]);
		const stale = await run(providers, endpoint.id, "already");
		assert.match(stale.error, unconfirmedKey);
		assert.deepEqual(stale.sent, [], "no model request goes with a key whose replacement failed, after a restart too");
		assert.equal(asked.some((a) => a.path === "/endpoint/v1/models"), false);
		const listed = (await providers.listProviders()).find((p) => p.id === endpoint.id)!;
		assert.equal(Object.hasOwn(listed.endpoint!, "keyUnconfirmed"), false);
		assert.equal(listed.endpoint!.keyNeedsEntry, true, "settings say its key must be entered again");
	}
	const forgedClear = { ...failedPair, key: undefined, keyUnconfirmed: false };
	await providers.saveEndpoint(forgedClear);
	await assert.rejects(providers.setKey(endpoint.id, "endpoint-lone-fixture-key"), { message: keyAlone });
	asked.length = 0;
	assert.equal(storedEndpoint().keyUnconfirmed, true);
	assert.deepEqual((await providers.refresh({ id: endpoint.id })).providers, [skipped]);
	assert.match((await run(providers, endpoint.id, "already")).error, unconfirmedKey, "no key set by itself vouches for the address");
	assert.equal(asked.length, 0);
	await providers.saveEndpoint(changedEndpoint);
	assert.equal(Object.hasOwn(storedEndpoint(), "keyUnconfirmed"), false);
	assert.deepEqual((await run(providers, endpoint.id, "already")).sent, [["/endpoint-edited/v1/chat/completions", "Bearer endpoint-new-fixture-key"]], "saving it again with its key is the retry");
	asked.length = 0;
	const forgedSet = { ...changedEndpoint, key: undefined, keyUnconfirmed: true };
	await providers.saveEndpoint(forgedSet);
	assert.equal(Object.hasOwn(storedEndpoint(), "keyUnconfirmed"), false);
	assert.equal(resultOf(await providers.refresh({ id: endpoint.id }), endpoint.id).outcome, "same");
	assert.deepEqual(asked.map((a) => [a.path, a.headers.authorization]), [["/endpoint-edited/v1/models", "Bearer endpoint-new-fixture-key"]]);

	const clearing = gate();
	keyWrite = clearing;
	const confirmedSave = providers.saveEndpoint(changedEndpoint);
	try {
		await clearing.started.promise;
		assert.equal(storedEndpoint().keyUnconfirmed, true, "the disk guard precedes the key write");
		mkdirSync(`${endpointFile}.new`);
		keyWrite = undefined;
		clearing.release.resolve();
		await confirmedSave;
	} finally {
		keyWrite = undefined;
		clearing.release.resolve();
		rmSync(`${endpointFile}.new`, { force: true, recursive: true });
	}
	assert.equal(lines.filter((line) => line === "pi² saved the endpoint's key but could not clear its refresh mark on disk.").length, 1);
	assert.equal(storedEndpoint().keyUnconfirmed, true);
	endpointModels = [{ id: "keeps-guard" }];
	assert.equal(resultOf(await providers.refresh({ id: endpoint.id }), endpoint.id).outcome, "new", "the key was confirmed for this run");
	providers.removeModel(endpoint.id, "keeps-guard");
	endpointModels = [];
	assert.equal(storedEndpoint().keyUnconfirmed, true, "rewriting the models keeps the disk guard");
	providers = setup();
	assert.deepEqual((await providers.refresh({ id: endpoint.id })).providers, [skipped]);
	await providers.saveEndpoint(changedEndpoint);
	assert.equal(Object.hasOwn(storedEndpoint(), "keyUnconfirmed"), false);
	step("endpoint keys stay unconfirmed after a restart until a key save succeeds");

	// An endpoint's key is never written by itself (#1747): setKey, which built-in providers' keys are saved with, refuses
	// its id, and the endpoint goes on with the key it was saved with.
	const beforeLone = readFileSync(endpointFile, "utf8");
	for (const lone of ["endpoint-lone-fixture-key", " "]) await assert.rejects(providers.setKey(endpoint.id, lone), { message: keyAlone });
	assert.equal(readFileSync(endpointFile, "utf8"), beforeLone);
	assert.equal(await keyIn(credentials, endpoint.id), changedEndpoint.key);
	assert.deepEqual((await run(providers, endpoint.id, "already")).sent, [["/endpoint-edited/v1/chat/completions", "Bearer endpoint-new-fixture-key"]]);
	await providers.setKey("bulk", ` ${refreshKey} `);
	assert.deepEqual(await credentials.read("bulk"), { type: "api_key", key: refreshKey }, "a built-in provider's key is saved as before");
	step("an endpoint's key cannot be written by itself; a built-in provider's can");

	providers = setup(10);
	const stuck = gate();
	keyWrite = stuck;
	asked.length = 0;
	const stuckSave = providers.saveEndpoint(changedEndpoint);
	try {
		await stuck.started.promise;
		const abort = new AbortController();
		let guard: ReturnType<typeof setTimeout> | undefined;
		try {
			const tooLong = new Promise<never>((_, reject) => { guard = setTimeout(() => reject(new Error("a stuck save pinned the round")), 1000); });
			const cancelled = providers.refresh({ id: endpoint.id }, abort.signal);
			abort.abort();
			assert.deepEqual((await Promise.race([cancelled, tooLong])).providers, [waitFailed]);
			const expired = providers.refresh({ id: endpoint.id });
			assert.deepEqual((await Promise.race([expired, tooLong])).providers, [waitFailed]);
		} finally { clearTimeout(guard); }
		assert.equal(asked.length, 0);
	} finally { keyWrite = undefined; stuck.release.resolve(); await stuckSave; }
	providers.removeModel(endpoint.id, "endpoint-fresh");
	assert.equal(await row("endpoint-fresh"), undefined);
	step("a round adds at most 500 per provider; a custom endpoint keeps its own additions and honors an empty list");

	const newAddress = { name: "Reused Endpoint", baseUrl: `${origin}/reused/v1`, api: "openai-completions", models: [{ id: "already" }] };
	const oldKeyValue = "old-endpoint-fixture-key";
	for (const scenario of ["delete works on creation", "delete also fails on creation", "restart with a key but no row"]) {
		if (scenario === "restart with a key but no row") {
			await credentials.modify(reusedId, async () => ({ type: "api_key", key: oldKeyValue }));
			providers = setup();
			assert.equal((await providers.listProviders()).some((p) => p.id === reusedId), false);
		} else {
			const oldEndpoint = await providers.saveEndpoint({ ...newAddress, baseUrl: `${origin}/reused-old/v1`, key: oldKeyValue });
			assert.equal(oldEndpoint.id, reusedId);
			failDeletingReusedKey = true;
			await assert.rejects(providers.removeEndpoint(reusedId), /fixture key removal failed/);
		}
		assert.equal(await keyIn(credentials, reusedId), oldKeyValue);
		const failsAgain = scenario === "delete also fails on creation";
		failDeletingReusedKey = failsAgain;
		let created;
		try { created = await providers.saveEndpoint(newAddress); } finally { failDeletingReusedKey = false; }
		assert.equal(created.id, reusedId);
		assert.equal(Object.hasOwn(created, "keyUnconfirmed"), false);
		asked.length = 0;
		const daily = resultOf(await providers.refreshStored(), reusedId);
		const manual = resultOf(await providers.refresh({ id: reusedId }), reusedId);
		const requests = asked.filter((a) => a.path === "/reused/v1/models");
		if (failsAgain) {
			const refusal = { ...skipped, id: reusedId, name: newAddress.name };
			assert.deepEqual([daily, manual], [refusal, refusal]);
			assert.equal(requests.length, 0);
			const row = JSON.parse(readFileSync(endpointFile, "utf8")).find((e: { id: string }) => e.id === reusedId);
			assert.equal(row.keyUnconfirmed, true);
			assert.equal(lines.filter((line) => line === "pi² could not clear a previous key for the new endpoint; refresh will skip it.").length, 1);
			assert.equal(lines.some((line) => line.includes(oldKeyValue)), false);
			const refused = await run(providers, reusedId, "already");
			assert.match(refused.error, unconfirmedKey);
			assert.deepEqual(refused.sent, [], "nor is a model request sent with the key left under the id");
			// Opened again before any key is saved: the old key is still stored, and still goes nowhere.
			providers = setup();
			assert.equal(await keyIn(credentials, reusedId), oldKeyValue);
			asked.length = 0;
			assert.deepEqual(resultOf(await providers.refreshStored(), reusedId), refusal);
			assert.deepEqual(resultOf(await providers.refresh({ id: reusedId }), reusedId), refusal);
			const reopened = await run(providers, reusedId, "already");
			assert.match(reopened.error, unconfirmedKey);
			assert.deepEqual(asked.filter((a) => a.path.startsWith("/reused")), [], "after a restart, neither a refresh nor a model request is sent");
			assert.ok(!JSON.stringify(asked.map((a) => a.headers)).includes(oldKeyValue), "and the old key goes nowhere");
			// Saving the endpoint with a key of its own is the way back.
			await providers.saveEndpoint({ ...newAddress, id: reusedId, key: "reused-new-fixture-key" });
			assert.equal(Object.hasOwn(JSON.parse(readFileSync(endpointFile, "utf8")).find((e: { id: string }) => e.id === reusedId), "keyUnconfirmed"), false);
			assert.equal(resultOf(await providers.refresh({ id: reusedId }), reusedId).outcome, "same");
			assert.deepEqual((await run(providers, reusedId, "already")).sent, [["/reused/v1/chat/completions", "Bearer reused-new-fixture-key"]]);
			assert.deepEqual(asked.filter((a) => a.path.startsWith("/reused")).map((a) => [a.path, a.headers.authorization]), [["/reused/v1/models", "Bearer reused-new-fixture-key"], ["/reused/v1/chat/completions", "Bearer reused-new-fixture-key"]]);
			assert.ok(!JSON.stringify(asked.map((a) => a.headers)).includes(oldKeyValue));
		} else {
			assert.equal(await credentials.read(reusedId), undefined);
			assert.equal(daily, undefined, "a keyless endpoint is not asked by itself");
			assert.equal(manual.outcome, "same");
			assert.deepEqual(requests.map((a) => [a.headers.authorization, a.headers["x-api-key"]]), [[undefined, undefined]]);
			assert.deepEqual((await run(providers, reusedId, "already")).sent, [["/reused/v1/chat/completions", "Bearer no-key"]], "a keyless endpoint's model is asked without a key");
		}
		await providers.removeEndpoint(reusedId);
	}
	step("a new keyless endpoint never refreshes or runs with the key left under a reused id");

	// An endpoint's own settings for each model: context size, pictures and thinking, from the person or its server.
	{
		const optionsHome = mkdtempSync(join(tmpdir(), "pi2-lists-options-"));
		const touched: string[] = [];
		const store = new class extends InMemoryCredentialStore {
			override async delete(...args: Parameters<InMemoryCredentialStore["delete"]>) {
				touched.push(`delete ${args[0]}`);
				return super.delete(...args);
			}

			override async modify(...args: Parameters<InMemoryCredentialStore["modify"]>) {
				touched.push(`modify ${args[0]}`);
				return super.modify(...args);
			}
		}();
		const hiddenOptions: Record<string, string[]> = {};
		const openOptions = () => new Providers(optionsHome, store, () => "device", {
			builtins: standIns,
			hideNewModels: (id, ids) => { hiddenOptions[id] = [...hiddenOptions[id] ?? [], ...ids]; },
		});
		let local = openOptions();
		const file = join(optionsHome, "endpoints.json");
		const storedModels = (id: string) => JSON.parse(readFileSync(file, "utf8")).find((e: { id: string }) => e.id === id).models as Record<string, unknown>[];
		// What a request is built with, and what both clients are told of the model.
		const shape = (provider: string, id: string) => {
			const model = local.models.getModel(provider, id);
			if (model === undefined) return undefined;
			const { compat } = model as { compat?: { supportsReasoningEffort?: boolean } };
			return {
				api: model.api, contextWindow: model.contextWindow, maxTokens: model.maxTokens, input: model.input, reasoning: model.reasoning,
				effort: compat?.supportsReasoningEffort, levels: model.reasoning ? getSupportedThinkingLevels(model) : [],
			};
		};
		const offered = async (provider: string, id: string) => {
			const row = (await local.listModels()).find((model) => model.provider === provider && model.id === id);
			return row && { contextWindow: row.contextWindow, vision: row.vision, thinkingLevels: row.thinkingLevels };
		};
		const customIds = async () => (await local.listProviders()).filter((p) => p.kind === "custom").map((p) => p.id);
		const api = "openai-completions";
		const off = { api, contextWindow: 128_000, maxTokens: 16_384, input: ["text"], reasoning: false, effort: false, levels: [] };
		try {
			const base = { name: "Options", baseUrl: `${origin}/options/v1`, api };
			const { id } = await local.saveEndpoint({ ...base, key: "options-fixture-key", models: [
				{ id: " manual-wide ", name: " Wide ", contextWindow: 262_144, vision: true, reasoning: true },
				{ id: "manual-off", vision: false, reasoning: false },
				{ id: "manual-default", name: null, contextWindow: null, vision: null, reasoning: null } as never,
				{ id: "manual-tiny", contextWindow: 1 },
				{ id: "   " },
			] });
			assert.deepEqual(storedModels(id), [
				{ id: "manual-wide", name: "Wide", contextWindow: 262_144, reasoning: true, vision: true },
				{ id: "manual-off", reasoning: false, vision: false },
				{ id: "manual-default" },
				{ id: "manual-tiny", contextWindow: 1 },
			]);
			const thinks = shape(id, "manual-wide")!.levels;
			assert.ok(thinks.includes("off") && thinks.includes("high"), thinks.join());
			assert.deepEqual(shape(id, "manual-wide"), { api, contextWindow: 262_144, maxTokens: 16_384, input: ["text", "image"], reasoning: true, effort: true, levels: thinks });
			assert.deepEqual(shape(id, "manual-off"), off);
			assert.deepEqual(shape(id, "manual-default"), off);
			assert.deepEqual(shape(id, "manual-tiny"), { ...off, contextWindow: 1, maxTokens: 1 });
			assert.equal(local.models.getModel(id, "manual-wide")?.name, "Wide");
			assert.deepEqual(await offered(id, "manual-wide"), { contextWindow: 262_144, vision: true, thinkingLevels: thinks });
			assert.deepEqual(await offered(id, "manual-off"), { contextWindow: 128_000, vision: false, thinkingLevels: [] });
			assert.deepEqual(await offered(id, "manual-tiny"), { contextWindow: 1, vision: false, thinkingLevels: [] });
			assert.deepEqual(touched, [`modify ${id}`]);
			step("manual ids keep the context size, pictures and thinking given, an explicit Off included; a model given none takes the defaults");

			const savedFile = readFileSync(file, "utf8");
			const before = JSON.stringify(["manual-wide", "manual-off", "manual-tiny"].map((model) => shape(id, model)));
			const tokens = /^The context size of bad must be a whole number of tokens, from 1 to 9,007,199,254,740,991$/;
			const refusals: [Record<string, unknown>, RegExp][] = [
				...[0, -5, 1.5, "4096", true, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, 1e300].map((contextWindow): [Record<string, unknown>, RegExp] => [{ models: [{ id: "bad", contextWindow }] }, tokens]),
				[{ models: [{ id: "bad", vision: "yes" }] }, /^Seeing pictures for bad must be on or off \(true or false\)$/],
				[{ models: [{ id: "bad", vision: 0 }] }, /^Seeing pictures for bad must be on or off/],
				[{ models: [{ id: "bad", reasoning: 1 }] }, /^Thinking for bad must be on or off \(true or false\)$/],
				[{ models: [{ id: "bad", name: 5 }] }, /^The name of bad must be text$/],
				[{ models: [{ id: "bad" }, { id: " bad" }] }, /^The model bad is listed twice$/],
				[{ models: [{ id: "fine" }, null] }, /^Each of the endpoint's models needs its id, as the server names it$/],
				[{ models: [{ id: 5 }] }, /^Each of the endpoint's models needs its id/],
				[{ models: [["bad"]] }, /^Each of the endpoint's models needs its id/],
				[{ models: [{ id: " " }] }, /^Add at least one model$/],
				[{ models: "manual-wide" }, /^Add at least one model$/],
				[{ models: undefined }, /^Add at least one model$/],
				[{ name: 5 }, /^Give the endpoint a name$/],
				[{ name: " " }, /^Give the endpoint a name$/],
				[{ baseUrl: 5 }, /^The base URL must start with http:\/\/ or https:\/\/$/],
				[{ baseUrl: "ftp://127.0.0.1/v1" }, /^The base URL must start/],
				[{ api: "google-generative-ai" }, /^Unknown API style: google-generative-ai$/],
				[{ key: 42 }, /^The endpoint's key must be text$/],
				[{ id: 7 }, /^Unknown endpoint: 7$/],
				[{ id: "custom-not-there" }, /^Unknown endpoint: custom-not-there$/],
			];
			for (const [change, refusal] of refusals) {
				// As a new endpoint with a key and without one, and as an edit with a key and without one.
				for (const form of [{ key: "options-other-key" }, {}, { id, key: "options-other-key" }, { id }]) {
					await assert.rejects(local.saveEndpoint({ ...base, models: [{ id: "fine" }], ...form, ...change } as never), (error: Error) => {
						assert.match(error.message, refusal, JSON.stringify([form, change]));
						return true;
					});
				}
			}
			await assert.rejects(local.saveEndpoint(null as never), { message: "Give the endpoint a name" });
			assert.equal(readFileSync(file, "utf8"), savedFile);
			assert.deepEqual(touched, [`modify ${id}`], "no key was written or cleared");
			assert.equal(await keyIn(store, id), "options-fixture-key");
			assert.equal(JSON.stringify(["manual-wide", "manual-off", "manual-tiny"].map((model) => shape(id, model))), before);
			assert.deepEqual(await customIds(), [id]);
			step("a malformed save is refused before anything is written or any key is written or cleared");

			optionsModels = [
				{ id: "manual-off", vision: true, thinking_levels: ["off", "high"], context_length: 999 },
				{ id: "fetched-hints", name: "Fetched Hints", context_length: 32_768, max_tokens: 2048, vision: true, thinking_levels: ["off", "low", "high"] },
				{ id: "fetched-bare" },
				{ id: "fetched-odd", context_length: 1e300, max_tokens: 2 ** 53, vision: "yes", thinking_levels: ["lots"] },
				{ id: " fetched-padded " },
			];
			const refreshed = (await local.refresh({ id })).providers.find((p) => p.id === id)!;
			assert.deepEqual(refreshed.added.map((model) => model.id), ["fetched-hints", "fetched-bare", "fetched-odd"]);
			assert.deepEqual(hiddenOptions[id], ["fetched-hints", "fetched-bare", "fetched-odd"]);
			const fetched = storedModels(id);
			assert.deepEqual(fetched.find((model) => model.id === "manual-off"), { id: "manual-off", reasoning: false, vision: false });
			assert.deepEqual(fetched.find((model) => model.id === "fetched-hints"), {
				id: "fetched-hints", name: "Fetched Hints", contextWindow: 32_768, maxTokens: 2048, vision: true, thinkingLevels: ["off", "low", "high"], reasoning: true, found: "refresh", new: true,
			});
			assert.deepEqual(fetched.find((model) => model.id === "fetched-bare"), { id: "fetched-bare", found: "refresh", new: true });
			assert.deepEqual(fetched.find((model) => model.id === "fetched-odd"), { id: "fetched-odd", found: "refresh", new: true });
			assert.deepEqual(shape(id, "manual-off"), off);
			assert.deepEqual(shape(id, "fetched-hints"), { api, contextWindow: 32_768, maxTokens: 2048, input: ["text", "image"], reasoning: true, effort: true, levels: ["off", "low", "high"] });
			assert.deepEqual(shape(id, "fetched-bare"), off);
			assert.deepEqual(shape(id, "fetched-odd"), off);
			assert.deepEqual(await offered(id, "fetched-hints"), { contextWindow: 32_768, vision: true, thinkingLevels: ["off", "low", "high"] });
			step("a refresh adds fetched ids with the hints a model can use, and leaves a model the person set alone");

			// As the Mac app saves an edit: what the endpoint has, with pictures sent only when ticked, and no key.
			touched.length = 0;
			await local.saveEndpoint({ ...base, id, models: [
				{ id: "manual-wide", name: "Wide", contextWindow: 262_144, reasoning: true, vision: true },
				{ id: "manual-off", reasoning: false },
				{ id: "manual-tiny", contextWindow: Number.MAX_SAFE_INTEGER },
				{ id: "fetched-hints", name: "Fetched Hints", contextWindow: 32_768, reasoning: false, vision: false },
				{ id: "fetched-bare", contextWindow: 8192, reasoning: true, vision: true },
				{ id: "fetched-odd" },
				{ id: "manual-new", contextWindow: 4096 },
			] });
			assert.deepEqual(touched, [], "an edit without a key keeps the key as it was");
			assert.equal(await keyIn(store, id), "options-fixture-key");
			const edited = storedModels(id);
			assert.deepEqual(edited.map((model) => model.id), ["manual-wide", "manual-off", "manual-tiny", "fetched-hints", "fetched-bare", "fetched-odd", "manual-new"]);
			assert.deepEqual(edited[1], { id: "manual-off", reasoning: false });
			assert.deepEqual(edited[3], {
				id: "fetched-hints", name: "Fetched Hints", contextWindow: 32_768, reasoning: false, vision: false, found: "refresh", new: true, maxTokens: 2048, thinkingLevels: ["off", "low", "high"],
			});
			assert.equal(local.models.getModel(id, "manual-default"), undefined);
			assert.deepEqual(shape(id, "manual-off"), off);
			assert.deepEqual(shape(id, "manual-tiny"), { ...off, contextWindow: Number.MAX_SAFE_INTEGER });
			assert.deepEqual(shape(id, "fetched-hints"), { ...off, contextWindow: 32_768, maxTokens: 2048 });
			assert.deepEqual(shape(id, "fetched-bare"), { api, contextWindow: 8192, maxTokens: 2048, input: ["text", "image"], reasoning: true, effort: true, levels: thinks });
			assert.deepEqual(shape(id, "manual-new"), { ...off, contextWindow: 4096, maxTokens: 1024 });
			assert.deepEqual(await offered(id, "fetched-hints"), { contextWindow: 32_768, vision: false, thinkingLevels: [] });
			assert.deepEqual((await local.refresh({ id })).providers.find((p) => p.id === id)?.added, []);
			assert.deepEqual(storedModels(id), edited, "the server's hints do not undo the person's Off for pictures or thinking");
			const snapshot = async () => JSON.stringify(await Promise.all(edited.map(async (model) => [shape(id, model.id as string), await offered(id, model.id as string)])));
			const beforeRestart = await snapshot();
			local = openOptions();
			assert.equal(await snapshot(), beforeRestart);
			step("an edit keeps what a refresh learnt and the key; Off survives a refresh, and a restart builds the same models");

			for (const other of ["openai-responses", "anthropic-messages"] as const) {
				const { id: otherId } = await local.saveEndpoint({ name: `Options ${other}`, baseUrl: `${origin}/options/v1`, api: other, models: [
					{ id: "other", contextWindow: 50_000, vision: true, reasoning: true },
					{ id: "other-off", vision: false, reasoning: false },
				] });
				const model = local.models.getModel(otherId, "other")!;
				assert.deepEqual([model.api, model.contextWindow, model.maxTokens, model.input, model.reasoning, "compat" in model], [other, 50_000, 12_500, ["text", "image"], true, false]);
				assert.ok(getSupportedThinkingLevels(model).includes("high"));
				assert.deepEqual(shape(otherId, "other-off"), { ...off, api: other, effort: undefined });
				await local.removeEndpoint(otherId);
			}
			step("Responses and Anthropic Messages endpoints take the same settings, without Chat Completions' compatibility fields");

			const stored = JSON.parse(readFileSync(file, "utf8"));
			stored[0].models.push(
				{ id: "stored-odd", name: 7, contextWindow: "big", maxTokens: -1, vision: "yes", reasoning: 1, thinkingLevels: "high", found: "elsewhere", new: "yes" },
				{ id: "stored-thinks", reasoning: true, thinkingLevels: ["off", "lots"] },
				{ name: "No id" },
				null,
				{ id: "manual-wide", contextWindow: 5 },
			);
			writeFileSync(file, JSON.stringify([...stored, { id: "broken", name: "Broken", baseUrl: `${origin}/options/v1`, api: "carrier-pigeon", models: [] }, null, "endpoint"]));
			local = openOptions();
			assert.deepEqual(await customIds(), [id]);
			const shown = (await local.listProviders()).find((p) => p.id === id)!.endpoint!.models;
			assert.deepEqual(shown.slice(-2), [{ id: "stored-odd" }, { id: "stored-thinks", reasoning: true, thinkingLevels: ["off"] }]);
			assert.deepEqual(shape(id, "stored-odd"), off);
			assert.equal(local.models.getModel(id, "stored-odd")?.name, "stored-odd");
			assert.deepEqual(shape(id, "stored-thinks"), { ...off, reasoning: true, effort: true, levels: thinks }, "levels that leave only Off give way to the API's own");
			assert.equal(shape(id, "manual-wide")?.contextWindow, 262_144, "the first stored entry for an id is the one used");
			assert.equal(local.models.getModels(id).length, edited.length + 2);
			writeFileSync(file, JSON.stringify({ not: "a list" }));
			local = openOptions();
			assert.deepEqual(await customIds(), []);
			step("a stored endpoint or setting that cannot be used is left out or takes the default, without stopping the engine");
		} finally {
			optionsModels = [];
			rmSync(optionsHome, { recursive: true, force: true });
		}
	}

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
	dynamicError = true;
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
		assert.ok(log.includes("refreshing dynamic's list of models failed: pi² could not refresh its list of models."));
		assert.doesNotMatch(log.join("\n"), /opaque-library-error|shortened creden/);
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

	const pendingRound = deferred<RefreshResult>();
	let ownedSignal: AbortSignal | undefined;
	let published = 0, armed = 0;
	const stopPending = startDailyRefresh({ refreshStored: (signal) => {
		ownedSignal = signal;
		return pendingRound.promise;
	} }, { setTimer: () => { armed++; return () => {}; }, log: () => {}, onRefreshed: () => { published++; } });
	stopPending();
	assert.equal(ownedSignal?.aborted, true);
	pendingRound.resolve({ at: 0, providers: [] });
	await turn();
	assert.deepEqual([published, armed], [0, 0]);

	let wakeAgain: (() => void) | undefined;
	let clock = 0, reports = 0, logCalls = 0;
	const stopThrowing = startDailyRefresh({ refreshStored: async () => ({ at: clock, providers: [failed] }) }, {
		clock: () => clock,
		setTimer: (wake) => { wakeAgain = wake; return () => {}; },
		log: async () => { logCalls++; throw new Error("test logger failure"); },
		onRefreshed: () => { reports++; throw new Error("test publication failure"); },
	});
	try {
		await turn();
		assert.deepEqual([reports, logCalls], [1, 2]);
		clock += day;
		assert.ok(wakeAgain);
		wakeAgain();
		await turn();
		assert.deepEqual([reports, logCalls], [2, 4]);
	} finally { stopThrowing(); }
	step("stopping a pending daily round suppresses publication and rearm; throwing callbacks cannot stop the next round");

	// An endpoint saved under `local`, the id of the models pi² ran on this Mac (#1736), by hand or by anything else, beside
	// one of the person's: never offered, asked or sent its key, so that it never answers a choice of one of those models.
	const reservedHome = mkdtempSync(join(tmpdir(), "pi2-lists-reserved-"));
	try {
		const file = join(reservedHome, "endpoints.json");
		writeFileSync(file, JSON.stringify([
			{ id: "local", name: "Not this Mac's", baseUrl: `${origin}/reserved-local/v1`, api: "openai-completions", models: [{ id: "pack-1736" }] },
			{ id: "custom-kept", name: "Kept", baseUrl: `${origin}/keyless/v1`, api: "openai-completions", models: [{ id: "kept-1" }] },
		]));
		const written = readFileSync(file, "utf8");
		const keys = new InMemoryCredentialStore();
		await keys.modify("local", async () => ({ type: "api_key", key: "reserved-fixture-key" }));
		const logged: string[] = [];
		const reserved = new Providers(reservedHome, keys, () => "device", { builtins: standIns, log: (...parts) => logged.push(parts.join(" ")) });
		asked.length = 0;
		assert.equal(reserved.models.getModel("local", "pack-1736"), undefined, "its model is never offered");
		assert.equal(reserved.models.getModel("custom-kept", "kept-1")?.baseUrl, `${origin}/keyless/v1`, "the person's other endpoint is as it was");
		const rows = await reserved.listProviders();
		assert.ok(rows.every((row) => row.endpoint?.id !== "local" && row.endpoint?.baseUrl !== `${origin}/reserved-local/v1`), "no endpoint row for it");
		assert.ok(rows.some((row) => row.endpoint?.id === "custom-kept"));
		await reserved.refresh({ id: "local" });
		await reserved.refresh({ id: "custom-kept" });
		await reserved.refreshStored();
		assert.ok(!asked.some((request) => request.path.startsWith("/reserved-local")), `nothing is sent to its address: ${JSON.stringify(asked.map((request) => request.path))}`);
		assert.ok(asked.some((request) => request.path === "/keyless/v1/models"), "the other endpoint is still asked");
		assert.equal(readFileSync(file, "utf8"), written, "the file is not rewritten as it loads");
		await assert.rejects(reserved.saveEndpoint({ id: "local", name: "Not this Mac's", baseUrl: `${origin}/reserved-local/v1`, api: "openai-completions", models: [{ id: "pack-1736" }], key: "another-fixture-key" }),
			/Unknown endpoint: local/);
		assert.ok((await reserved.saveEndpoint({ name: "local", baseUrl: `${origin}/keyless/v1`, api: "openai-completions", models: [{ id: "kept-2" }] })).id.startsWith("custom-"), "a new one named local is given an id of its own");
		assert.deepEqual(await keys.read("local"), { type: "api_key", key: "reserved-fixture-key" }, "the key under its id is neither used nor removed");
		assert.ok(logged.some((line) => line.includes("the id local")), `said in the log: ${JSON.stringify(logged)}`);
		step("an endpoint saved under local is never offered, asked, edited or sent its key; the person's other endpoints are as they were");
	} finally {
		rmSync(reservedHome, { recursive: true, force: true });
	}

	// Endpoints stored, by hand or restored from elsewhere, under an id that is not theirs to have (#1745): one id twice,
	// with a malformed twin and with two readable ones; a built-in provider's, the demo's, an MCP server token's, a former
	// provider's and ids pi² never gives endpoints; and a provider's that has pi²'s own form. A key is stored under the id
	// alone, so none of them may be offered, asked or sent one; the person's own endpoint goes on as it was.
	const twinsHome = mkdtempSync(join(tmpdir(), "pi2-lists-twins-"));
	const unregistered = ["custom-twin", "custom-pair", "mcp-github", "palm", "Custom-shout", "custom-", "custom-dot.dot"];
	const withSharedId = (options?: CreateModelsOptions) => {
		const models = standIns(options);
		models.setProvider(createProvider({ id: "custom-shared", name: "Shared", auth: { apiKey: keyAuth("Shared API key") } as never, models: [{ ...chat("shared-1", "openai-completions", `${origin}/shared/v1`), provider: "custom-shared" }], api: openAIResponsesApi() }));
		return models;
	};
	try {
		const file = join(twinsHome, "endpoints.json");
		const stored = [
			{ id: "custom-twin", name: "Twin", baseUrl: `${origin}/twin-a/v1`, api: "openai-completions", models: [{ id: "twin-1" }] },
			{ id: "custom-twin", name: "Twin", baseUrl: `${origin}/twin-b/v1`, api: "carrier-pigeon", models: [] },
			{ id: "custom-pair", name: "Pair A", baseUrl: `${origin}/pair-a/v1`, api: "openai-completions", models: [{ id: "pair-1" }] },
			{ id: "custom-kept", name: "Kept", baseUrl: `${origin}/keyless/v1`, api: "openai-completions", models: [{ id: "kept-1" }] },
			{ id: "custom-pair", name: "Pair B", baseUrl: `${origin}/pair-b/v1`, api: "openai-completions", models: [{ id: "pair-1" }], keyUnconfirmed: true },
			{ id: "anthropic", name: "Not Anthropic", baseUrl: `${origin}/not-anthropic/v1`, api: "anthropic-messages", models: [{ id: "claude-opus-5-5" }] },
			{ id: "demo", name: "Not the demo", baseUrl: `${origin}/not-demo/v1`, api: "openai-completions", models: [{ id: "demo-1" }] },
			{ id: "mcp-github", name: "Not a server's", baseUrl: `${origin}/not-mcp/v1`, api: "openai-completions", models: [{ id: "mcp-1" }] },
			{ id: "palm", name: "Not a former provider's", baseUrl: `${origin}/not-former/v1`, api: "openai-completions", models: [{ id: "former-1" }] },
			{ id: "Custom-shout", name: "Not pi²'s", baseUrl: `${origin}/not-upper/v1`, api: "openai-completions", models: [{ id: "upper-1" }] },
			{ id: "custom-", name: "Not pi²'s", baseUrl: `${origin}/not-empty/v1`, api: "openai-completions", models: [{ id: "empty-1" }] },
			{ id: "custom-dot.dot", name: "Not pi²'s", baseUrl: `${origin}/not-dot/v1`, api: "openai-completions", models: [{ id: "dot-1" }] },
			{ id: "custom-shared", name: "Not Shared", baseUrl: `${origin}/not-shared/v1`, api: "openai-completions", models: [{ id: "shared-1" }] },
		];
		writeFileSync(file, JSON.stringify(stored));
		const written = readFileSync(file, "utf8");
		const touched: string[] = [];
		const keys = new class extends InMemoryCredentialStore {
			override async delete(...args: Parameters<InMemoryCredentialStore["delete"]>) {
				touched.push(`delete ${args[0]}`);
				return super.delete(...args);
			}

			override async modify(...args: Parameters<InMemoryCredentialStore["modify"]>) {
				touched.push(`modify ${args[0]}`);
				return super.modify(...args);
			}
		}();
		const fixtureKeys: Record<string, string> = {
			"custom-twin": "twin-fixture-key", "custom-pair": "pair-fixture-key", "custom-kept": "kept-fixture-key", anthropic: "anthropic-own-fixture-key",
			"mcp-github": "mcp-fixture-token", palm: "former-fixture-key", "Custom-shout": "shout-fixture-key", "custom-shared": "shared-own-fixture-key",
		};
		for (const [id, key] of Object.entries(fixtureKeys)) await keys.modify(id, async () => ({ type: "api_key", key }));
		touched.length = 0;
		const logged: string[] = [];
		let loaded: string[] = [];
		const openTwins = () => {
			logged.length = 0;
			const opened = new Providers(twinsHome, keys, () => "device", { builtins: withSharedId, log: (...parts) => logged.push(parts.join(" ")), hideNewModels: () => {} });
			loaded = [...logged];
			return opened;
		};
		let twins = openTwins();
		const extra: string[] = [];
		const guarded = async () => {
			for (const id of unregistered) assert.equal(twins.models.getProvider(id), undefined, `${id} is not registered`);
			assert.equal(twins.models.getModel("demo", "demo-1")?.baseUrl.startsWith(origin), false, "the demo model is its own");
			assert.equal(twins.models.getModel("anthropic", "claude-opus-5-5")?.baseUrl, `${origin}/anthropic`, "the built-in provider is its own");
			assert.equal(twins.models.getModel("custom-shared", "shared-1")?.baseUrl, `${origin}/shared/v1`, "so is a provider with an id of pi²'s form");
			const rows = await twins.listProviders();
			assert.deepEqual(rows.filter((row) => row.kind === "custom").map((row) => [row.id, row.endpoint?.baseUrl]).sort(), [["custom-kept", `${origin}/keyless/v1`], ...extra.map((id) => [id, `${origin}/keyless/v1`])].sort());
			for (const id of ["anthropic", "custom-shared"]) assert.equal(rows.find((row) => row.id === id)?.kind, "builtin");
			asked.length = 0;
			for (const id of unregistered) assert.deepEqual((await twins.refresh({ id })).providers, []);
			await twins.refresh();
			await twins.refreshStored();
			for (const id of unregistered) {
				const twin = { ...twins.models.getModel("custom-kept", "kept-1")!, provider: id, baseUrl: `${origin}/twin-a/v1` };
				const answer = await twins.models.complete(twin, { messages: [{ role: "user", content: "fixture", timestamp: 0 }] });
				assert.match(answer.errorMessage ?? "", new RegExp(`Unknown provider: ${id}`));
			}
			const kept = await run(twins, "custom-kept", "kept-1");
			assert.deepEqual(kept.sent, [["/keyless/v1/chat/completions", "Bearer kept-fixture-key"]], "the person's own endpoint is asked with its own key");
			const sentWith = asked.map((request) => [request.path, request.headers.authorization ?? request.headers["x-api-key"]]);
			assert.ok(!sentWith.some(([path]) => /^\/(twin|pair|not-)/.test(String(path))), `nothing is sent to a stored address under a guarded id: ${JSON.stringify(sentWith)}`);
			assert.ok(!sentWith.some(([, key]) => /twin-fixture|pair-fixture|mcp-fixture|former-fixture|shout-fixture/.test(String(key))), "nor any key stored under a guarded id");
			assert.ok(sentWith.filter(([, key]) => String(key).includes("anthropic-own-fixture-key")).every(([path]) => String(path).startsWith("/anthropic/")), "the built-in key goes to its own provider alone");
			assert.ok(sentWith.filter(([, key]) => String(key).includes("shared-own-fixture-key")).every(([path]) => String(path).startsWith("/shared/")));
			assert.deepEqual(touched, [], "no key under any id was written or cleared");
			for (const [id, key] of Object.entries(fixtureKeys)) assert.deepEqual(await keys.read(id), { type: "api_key", key });
		};
		await guarded();
		assert.equal(readFileSync(file, "utf8"), written, "the file is not rewritten as it loads");
		const twice = "a saved endpoint under an id stored for more than one endpoint was left out";
		const notGiven = "a saved endpoint under an id pi² does not give endpoints was left out";
		// Said, without repeating an id the file gave, in the file's order; the malformed twin is counted.
		assert.deepEqual(loaded, [twice, twice, twice, ...Array(7).fill(notGiven), "a saved endpoint under the id of a provider pi² has was left out", "1 saved endpoint(s) could not be read and were left out"]);
		step("a stored endpoint under an id stored twice, a malformed twin's too, or not one pi² gives endpoints is not registered, asked or sent a key");

		for (const id of [...unregistered, "anthropic", "demo", "custom-shared"]) {
			await assert.rejects(twins.saveEndpoint({ id, name: "Edited", baseUrl: `${origin}/keyless/v1`, api: "openai-completions", models: [{ id: "m" }], key: "edit-fixture-key" }), new RegExp(`Unknown endpoint: ${id}`));
			await assert.rejects(twins.removeEndpoint(id), new RegExp(`Unknown endpoint: ${id}`));
		}
		const added = await twins.saveEndpoint({ name: "Twin", baseUrl: `${origin}/keyless/v1`, api: "openai-completions", models: [{ id: "kept-1" }] });
		const pair = await twins.saveEndpoint({ name: "Pair", baseUrl: `${origin}/keyless/v1`, api: "openai-completions", models: [{ id: "kept-1" }] });
		assert.deepEqual([added.id, pair.id], ["custom-twin-2", "custom-pair-2"], "a new endpoint is never given a withheld id, nor its key");
		extra.push(added.id, pair.id);
		assert.deepEqual(touched.filter((entry) => !entry.endsWith("-2")), []);
		touched.length = 0;
		const saved = JSON.parse(readFileSync(file, "utf8")) as unknown[];
		assert.deepEqual(saved.slice(3), stored.filter((_, index) => index !== 3), "what was left out stays in the file as it was");
		twins = openTwins();
		await guarded();
		assert.deepEqual((await run(twins, added.id, "kept-1")).sent, [["/keyless/v1/chat/completions", "Bearer no-key"]]);
		step("edits and removals of a withheld id are refused, new endpoints take ids of their own, and a restart withholds the same");
	} finally {
		rmSync(twinsHome, { recursive: true, force: true });
	}

	// One malformed entry of pi²'s own form, with no twin and an old key under its id: the id stays its own, so an
	// endpoint saved again under the same name takes another, clears nothing, and is never sent that key.
	const soloHome = mkdtempSync(join(tmpdir(), "pi2-lists-solo-"));
	try {
		const file = join(soloHome, "endpoints.json");
		const malformed = { id: "custom-solo", name: "Solo", baseUrl: `${origin}/solo-old/v1`, api: "carrier-pigeon", models: [{ id: "solo-1" }] };
		writeFileSync(file, JSON.stringify([malformed]));
		const touched: string[] = [];
		const keys = new class extends InMemoryCredentialStore {
			override async delete(...args: Parameters<InMemoryCredentialStore["delete"]>) {
				touched.push(`delete ${args[0]}`);
				return super.delete(...args);
			}

			override async modify(...args: Parameters<InMemoryCredentialStore["modify"]>) {
				touched.push(`modify ${args[0]}`);
				return super.modify(...args);
			}
		}();
		const oldKey = { type: "api_key" as const, key: "solo-old-fixture-key" };
		await keys.modify("custom-solo", async () => oldKey);
		touched.length = 0;
		const openSolo = () => new Providers(soloHome, keys, () => "device", { builtins: standIns, hideNewModels: () => {} });
		let solo = openSolo();
		assert.equal(solo.models.getProvider("custom-solo"), undefined);
		asked.length = 0;
		const again = await solo.saveEndpoint({ name: "Solo", baseUrl: `${origin}/keyless/v1`, api: "openai-completions", models: [{ id: "solo-1" }] });
		assert.equal(again.id, "custom-solo-2", "the malformed entry's id is kept for it");
		assert.deepEqual(touched, ["delete custom-solo-2"], "only the new id is cleared");
		const soloRun = async () => {
			assert.equal((await solo.refresh({ id: again.id })).providers.find((p) => p.id === again.id)?.outcome, "same");
			assert.deepEqual((await run(solo, again.id, "solo-1")).sent, [["/keyless/v1/chat/completions", "Bearer no-key"]]);
			assert.deepEqual((await solo.refresh({ id: "custom-solo" })).providers, []);
			assert.ok(!asked.some((a) => a.path.startsWith("/solo-old")), "nothing goes to the malformed entry's address");
			assert.ok(!JSON.stringify(asked.map((a) => a.headers)).includes(oldKey.key), "nor anywhere with its key");
			assert.deepEqual(await keys.read("custom-solo"), oldKey, "which is neither used nor removed");
		};
		await soloRun();
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).at(-1), malformed, "the malformed entry stays in the file as it was");
		solo = openSolo();
		asked.length = 0;
		await soloRun();
		assert.deepEqual(touched, ["delete custom-solo-2"]);
		step("one malformed entry's id, with an old key and no twin, is kept: a new endpoint of the same name takes another and is never sent that key");
	} finally {
		rmSync(soloHome, { recursive: true, force: true });
	}

	// A synthetic backup restored over endpoints changed since (#1747). It holds their addresses but not their keys, which
	// stay in the store as they are now, and an index of keys that says none is kept. The endpoint at the address it had
	// is sent its key; one moved since, given another API at its address, or removed with its key left behind, is sent no
	// key and no request until it is saved with its key again, after a restart too; one with no key works wherever it is.
	// One whose key save failed (#1745), in the data folder or now, or whose mark is damaged, sends nothing at all, with no
	// key kept too. Nothing reads or writes a key but the requests and the person's own saves.
	const restoreWork = mkdtempSync(join(tmpdir(), "pi2-lists-restore-"));
	try {
		const restoreHome = join(restoreWork, "home"), backupFolder = join(restoreWork, "backup");
		mkdirSync(restoreHome);
		mkdirSync(backupFolder);
		const at = (id: string, path: string) => ({ id, name: id, baseUrl: `${origin}/${path}/v1`, api: "openai-completions", models: [{ id: `${id}-model` }] });
		const now = [
			at("custom-same", "restore-same"), at("custom-moved", "restore-moved-now"), at("custom-free", "keyless"), at("custom-free-moved", "restore-free-now"),
			at("custom-styled", "restore-styled"), { ...at("custom-failed", "restore-failed"), keyUnconfirmed: true }, { ...at("custom-damaged", "restore-damaged"), keyRestored: "yes" },
		];
		const then = [
			at("custom-same", "restore-same"), at("custom-moved", "restore-moved-then"), at("custom-free", "keyless"), at("custom-free-moved", "keyless"), at("custom-gone", "restore-gone"),
			{ ...at("custom-styled", "restore-styled"), api: "anthropic-messages" }, at("custom-failed", "restore-failed"), at("custom-damaged", "restore-damaged"),
		];
		writeFileSync(join(restoreHome, "endpoints.json"), JSON.stringify(now));
		writeFileSync(join(restoreHome, "credentials.json"), JSON.stringify({ "custom-same": "api_key", "custom-moved": "api_key", "custom-gone": "api_key" }));
		writeFileSync(join(backupFolder, "manifest.json"), JSON.stringify({ app: "pi2", format: 1, createdAt: 0 }));
		writeFileSync(join(backupFolder, "session.sqlite"), "");
		writeFileSync(join(backupFolder, "endpoints.json"), JSON.stringify(then));
		writeFileSync(join(backupFolder, "credentials.json"), "{}");
		const touched: string[] = [], reads: string[] = [];
		let failing: string | undefined;
		const keys = new class extends InMemoryCredentialStore {
			override async read(...args: Parameters<InMemoryCredentialStore["read"]>) {
				reads.push(args[0]);
				return super.read(...args);
			}

			override async delete(...args: Parameters<InMemoryCredentialStore["delete"]>) {
				touched.push(`delete ${args[0]}`);
				return super.delete(...args);
			}

			override async modify(...args: Parameters<InMemoryCredentialStore["modify"]>) {
				touched.push(`modify ${args[0]}`);
				if (args[0] === failing) throw new Error("credential fixture write failed");
				return super.modify(...args);
			}
		}();
		const fixtureKeys: Record<string, string> = { "custom-same": "same-fixture-key", "custom-moved": "moved-fixture-key", "custom-gone": "gone-fixture-key", "custom-styled": "styled-fixture-key" };
		for (const [id, key] of Object.entries(fixtureKeys)) await keys.modify(id, async () => ({ type: "api_key", key }));
		touched.length = 0;
		restoreBackup(restoreHome, backupFolder);
		const openRestored = () => new Providers(restoreHome, keys, () => "device", { builtins: standIns, hideNewModels: () => {} });
		let restored = openRestored();
		const refused = (id: string) => ({ id, name: id, asked: null, outcome: "failed", added: [], unplaced: [], why: "pi² could not save this endpoint's key. Save the endpoint with its key again." });
		/**
		 * What settings show of each endpoint: "needs" its key entered again, "may" need it, or "-". Showing them writes
		 * nothing, reads no key but the one each provider's check already read, and shows no stored mark.
		 */
		const shown = async () => {
			const file = readFileSync(join(restoreHome, "endpoints.json"), "utf8"), wrote = touched.length;
			reads.length = 0;
			const rows = (await restored.listProviders()).filter((row) => row.kind === "custom");
			assert.equal(readFileSync(join(restoreHome, "endpoints.json"), "utf8"), file, "showing them writes no file");
			assert.equal(touched.length, wrote, "nor any key");
			for (const row of rows) {
				assert.ok(reads.filter((id) => id === row.id).length <= 1, `no read of its own for ${row.id}: ${JSON.stringify(reads)}`);
				assert.ok(!Object.hasOwn(row.endpoint!, "keyRestored") && !Object.hasOwn(row.endpoint!, "keyUnconfirmed"));
			}
			return Object.fromEntries(rows.map((row) => [row.id.slice("custom-".length), row.endpoint!.keyNeedsEntry === true ? "needs" : row.endpoint!.keyMayNeedEntry === true ? "may" : "-"]));
		};
		const unread = { same: "-", moved: "may", free: "-", "free-moved": "may", styled: "may", failed: "needs", damaged: "needs", gone: "may" };
		const read = { ...unread, moved: "needs", "free-moved": "-", styled: "needs", gone: "needs" };
		assert.deepEqual(await shown(), unread, "a restored endpoint whose key nothing has read yet may need it entered again");
		const guarded = async () => {
			asked.length = 0;
			assert.deepEqual((await run(restored, "custom-same", "custom-same-model")).sent, [["/restore-same/v1/chat/completions", "Bearer same-fixture-key"]], "the endpoint at the address it had is sent its key");
			for (const id of ["custom-moved", "custom-gone", "custom-styled", "custom-failed", "custom-damaged"]) {
				const stopped = await run(restored, id, `${id}-model`);
				const failed = id === "custom-failed" || id === "custom-damaged";
				// One whose key is held back by a restore says to enter it again on the Mac, not that a save failed.
				if (failed) assert.match(stopped.error, unconfirmedKey);
				else assert.ok(stopped.error.includes(restoredKeyWhy) && !unconfirmedKey.test(stopped.error), stopped.error);
				assert.deepEqual(stopped.sent, [], `${id} sends no request with the key under its id`);
				assert.deepEqual((await restored.refresh({ id })).providers, [failed ? refused(id) : { ...refused(id), why: restoredKeyWhy }]);
			}
			assert.deepEqual((await run(restored, "custom-free", "custom-free-model")).sent, [["/keyless/v1/chat/completions", "Bearer no-key"]]);
			assert.deepEqual((await run(restored, "custom-free-moved", "custom-free-moved-model")).sent, [["/keyless/v1/chat/completions", "Bearer no-key"]], "one with no key works at its restored address");
			assert.equal(resultOf(await restored.refresh({ id: "custom-free-moved" }), "custom-free-moved").outcome, "same");
			await restored.refreshStored();
			const sentWith = asked.map((request) => [request.path, request.headers.authorization ?? request.headers["x-api-key"]]);
			assert.ok(!sentWith.some(([path]) => /^\/restore-(moved|gone|styled|failed|damaged)/.test(String(path))), `nothing goes to a restored address a key was not given for: ${JSON.stringify(sentWith)}`);
			assert.ok(!sentWith.some(([, key]) => /moved-fixture|gone-fixture|styled-fixture/.test(String(key))), "nor with a key it was not given for");
			assert.ok(sentWith.filter(([, key]) => String(key).includes("same-fixture-key")).every(([path]) => String(path).startsWith("/restore-same/")));
			assert.ok(sentWith.some(([path, key]) => path === "/keyless/v1/models" && key === undefined), "the keyless endpoint is asked without a key");
			assert.deepEqual(touched, [], "no key was written or cleared");
			for (const [id, key] of Object.entries(fixtureKeys)) assert.deepEqual(await keys.read(id), { type: "api_key", key });
		};
		await guarded();
		assert.deepEqual(await shown(), read, "once read, one with a key kept needs it entered again and one with none needs nothing");
		restored = openRestored();
		assert.deepEqual(await shown(), unread, "after a restart nothing is known until a request or refresh reads it");
		await guarded();
		assert.deepEqual(await shown(), read);
		step("a restored endpoint is sent its key only at the address and API it had, after a restart too; one with no key works anywhere, but not one whose key save failed");

		// An ordinary edit, without a key, keeps what a restore held back, works as it did with no key kept, and changes no key.
		await restored.saveEndpoint({ ...then[5]!, name: "Styled edited" });
		await restored.saveEndpoint({ ...then[3]!, name: "Free edited" });
		assert.deepEqual(touched, [], "an edit without a key writes none");
		assert.deepEqual(await shown(), read);
		const editedStyled = await run(restored, "custom-styled", "custom-styled-model");
		assert.ok(editedStyled.error.includes(restoredKeyWhy));
		assert.deepEqual(editedStyled.sent, []);
		assert.deepEqual((await run(restored, "custom-free-moved", "custom-free-moved-model")).sent, [["/keyless/v1/chat/completions", "Bearer no-key"]]);
		assert.deepEqual(await keys.read("custom-styled"), { type: "api_key", key: "styled-fixture-key" });
		// Nor does moving it back, without a key, to the API style that key was saved with bring the key back into use.
		await assert.rejects(restored.saveEndpoint({ ...then[5]!, api: "openai-completions" }), { message: moveNeedsKey });
		assert.deepEqual(touched, []);
		assert.deepEqual(await shown(), read);
		step("an ordinary edit of a restored endpoint keeps its key held back, a keyless one working, and every key as it was");

		// Entering its key again where the write fails: it says the save failed, sends nothing, keeps the key it had, and the
		// next save with its key is sent with that key, after a restart too.
		const styledAgain = { ...then[5]!, name: "custom-styled", api: "openai-completions", key: "styled-new-fixture-key" };
		failing = "custom-styled";
		try {
			await assert.rejects(restored.saveEndpoint(styledAgain), /credential fixture write failed/);
		} finally { failing = undefined; }
		assert.deepEqual(await keys.read("custom-styled"), { type: "api_key", key: "styled-fixture-key" }, "no key was lost");
		for (const restart of [false, true]) {
			if (restart) restored = openRestored();
			assert.equal((await shown()).styled, "needs", "settings say its key must be entered again");
			const stopped = await run(restored, "custom-styled", "custom-styled-model");
			assert.match(stopped.error, unconfirmedKey);
			assert.deepEqual(stopped.sent, []);
		}
		touched.length = 0;
		await restored.saveEndpoint(styledAgain);
		assert.deepEqual(touched, ["modify custom-styled"]);
		for (const restart of [false, true]) {
			if (restart) restored = openRestored();
			assert.equal((await shown()).styled, "-", "entered again, it needs nothing");
			asked.length = 0;
			assert.deepEqual((await run(restored, "custom-styled", "custom-styled-model")).sent, [["/restore-styled/v1/chat/completions", "Bearer styled-new-fixture-key"]]);
		}
		touched.length = 0;
		step("a failed re-entry of a restored endpoint's key says the save failed and keeps the key; one that succeeds is used, after a restart too");

		await restored.saveEndpoint({ ...then[1]!, key: "moved-confirmed-fixture-key" });
		await restored.removeEndpoint("custom-gone");
		assert.deepEqual(touched, ["modify custom-moved", "delete custom-gone"]);
		assert.equal(await keys.read("custom-gone"), undefined, "removing it removes the key left under its id");
		asked.length = 0;
		assert.deepEqual((await run(restored, "custom-moved", "custom-moved-model")).sent, [["/restore-moved-then/v1/chat/completions", "Bearer moved-confirmed-fixture-key"]], "saved with its key, it is sent it");
		const row = JSON.parse(readFileSync(join(restoreHome, "endpoints.json"), "utf8")).find((e: { id: string }) => e.id === "custom-moved");
		assert.equal(Object.hasOwn(row, "keyUnconfirmed"), false);
		assert.equal(Object.hasOwn(row, "keyRestored"), false);
		assert.equal((await shown()).moved, "-");
		assert.equal("gone" in (await shown()), false);
		restored = openRestored();
		assert.equal((await shown()).moved, "-", "and after a restart");
		asked.length = 0;
		assert.deepEqual((await run(restored, "custom-moved", "custom-moved-model")).sent, [["/restore-moved-then/v1/chat/completions", "Bearer moved-confirmed-fixture-key"]], "and after a restart");
		step("saving a restored endpoint with its key confirms it; removing one removes the key left under its id");

		// A key save that failed before anything was kept (#1745): nothing is sent, with a key or without, after a restart too.
		failing = "custom-lost";
		try {
			await assert.rejects(restored.saveEndpoint({ name: "Lost", baseUrl: `${origin}/restore-lost/v1`, api: "openai-completions", models: [{ id: "lost-1" }], key: "lost-fixture-key" }), /credential fixture write failed/);
		} finally { failing = undefined; }
		assert.equal(await keys.read("custom-lost"), undefined, "no key was kept");
		for (const opened of [restored, openRestored()]) {
			asked.length = 0;
			const lost = await run(opened, "custom-lost", "lost-1");
			assert.match(lost.error, unconfirmedKey);
			assert.deepEqual(lost.sent, []);
			assert.deepEqual((await opened.refresh({ id: "custom-lost" })).providers, [{ ...refused("custom-lost"), name: "Lost" }]);
			assert.equal(asked.some((request) => request.path.startsWith("/restore-lost")), false);
		}
		step("an endpoint whose key save failed sends nothing, even with no key kept, after a restart too");
	} finally {
		rmSync(restoreWork, { recursive: true, force: true });
	}

	// A key goes only to the address and API style it was saved with (#1747). An edit that changes either needs the key
	// again: left blank, it is refused with nothing written, unless no key is kept. No failed save, stale edit, return to
	// an earlier address or restart sends a key anywhere else, and only removing the key makes the endpoint keyless.
	const movesHome = mkdtempSync(join(tmpdir(), "pi2-lists-moves-"));
	try {
		const file = join(movesHome, "endpoints.json");
		const touched: string[] = [];
		let failing: "read" | "modify" | "delete" | undefined;
		let reading: ReturnType<typeof gate> | undefined, writing: ReturnType<typeof gate> | undefined, clearing: ReturnType<typeof gate> | undefined;
		const keys = new class extends InMemoryCredentialStore {
			override async read(...args: Parameters<InMemoryCredentialStore["read"]>) {
				if (failing === "read") throw new Error("credential fixture read failed");
				const pending = reading, stored = await super.read(...args);
				if (pending !== undefined) {
					pending.started.resolve();
					await pending.release.promise;
				}
				return stored;
			}

			override async delete(...args: Parameters<InMemoryCredentialStore["delete"]>) {
				touched.push(`delete ${args[0]}`);
				const pending = clearing;
				if (pending !== undefined) {
					pending.started.resolve();
					await pending.release.promise;
				}
				if (failing === "delete") throw new Error("credential fixture removal failed");
				return super.delete(...args);
			}

			override async modify(...args: Parameters<InMemoryCredentialStore["modify"]>) {
				touched.push(`modify ${args[0]}`);
				const pending = writing;
				if (pending !== undefined) {
					pending.started.resolve();
					await pending.release.promise;
				}
				if (failing === "modify") throw new Error("credential fixture write failed");
				return super.modify(...args);
			}
		}();
		const openMoves = () => new Providers(movesHome, keys, () => "device", { builtins: standIns, hideNewModels: () => {} });
		let moves = openMoves();
		const at = (path: string, api = "openai-completions") => ({ name: "Moved", baseUrl: `${origin}/${path}/v1`, api, models: [{ id: "m" }] });
		const key = async (id: string) => {
			const stored = await keys.read(id);
			return stored?.type === "api_key" ? stored.key : undefined;
		};
		/** Every request, a model's and a refresh's, goes to `path` with `sent`; none goes at all where `path` is undefined. */
		const goesOnlyTo = async (id: string, path: string | undefined, sent?: string) => {
			for (const restart of [false, true]) {
				if (restart) moves = openMoves();
				const before = asked.length;
				const answer = await run(moves, id, "m");
				await moves.refresh({ id });
				const requests = asked.slice(before);
				if (path === undefined) {
					assert.match(answer.error, unconfirmedKey);
					assert.deepEqual(requests, [], "nothing is sent");
					continue;
				}
				assert.ok(requests.some((a) => a.path === `/${path}/v1/models`) && requests.some((a) => a.path !== `/${path}/v1/models`), `a refresh and a model request: ${JSON.stringify(requests.map((a) => a.path))}`);
				for (const a of requests) {
					assert.ok(a.path.startsWith(`/${path}/`), `${a.path} is not at ${path}`);
					const listing = a.path.endsWith("/models");
					const carried = a.headers["x-api-key"] ?? a.headers.authorization;
					if (sent === undefined) assert.equal(carried, listing ? undefined : "Bearer no-key");
					else assert.ok(carried === sent || carried === `Bearer ${sent}`, `${a.path} went with another key`);
				}
			}
		};
		/** An edit that is refused writes neither the file nor a key. */
		const refusedAsItWas = async (edit: Parameters<Providers["saveEndpoint"]>[0], message: string | RegExp) => {
			const text = readFileSync(file, "utf8"), wrote = touched.length;
			await assert.rejects(moves.saveEndpoint(edit), (error: Error) => {
				if (typeof message === "string") assert.equal(error.message, message);
				else assert.match(error.message, message);
				return true;
			});
			assert.equal(readFileSync(file, "utf8"), text);
			assert.equal(touched.length, wrote);
		};
		asked.length = 0;

		const { id } = await moves.saveEndpoint({ ...at("move-a"), key: "key-for-a" });
		for (const blank of [undefined, null, "", "  "]) {
			for (const elsewhere of [at("move-b"), at("move-a", "anthropic-messages"), at("move-a", "openai-responses"), at("move-b", "anthropic-messages")]) {
				await refusedAsItWas({ ...elsewhere, id, ...(blank === undefined ? {} : { key: blank as string }) }, moveNeedsKey);
			}
		}
		failing = "read";
		try { await refusedAsItWas({ ...at("move-b"), id }, /^pi² could not check whether it keeps a key for this endpoint/); } finally { failing = undefined; }
		assert.equal(await key(id), "key-for-a");
		await goesOnlyTo(id, "move-a", "key-for-a");
		touched.length = 0;
		await moves.saveEndpoint({ ...at("move-a"), id, name: "Renamed", baseUrl: ` ${origin}/move-a/v1// ` });
		assert.deepEqual(touched, [], "at the same address and API style, a blank key keeps the one saved");
		await goesOnlyTo(id, "move-a", "key-for-a");
		step("an endpoint's address or API style changes only with its key entered again; a blank one is refused with nothing written, or keeps the key where it was");

		await moves.saveEndpoint({ ...at("move-b"), id, key: "key-for-b" });
		await goesOnlyTo(id, "move-b", "key-for-b");
		await refusedAsItWas({ ...at("move-a"), id }, moveNeedsKey);
		await goesOnlyTo(id, "move-b", "key-for-b");
		await moves.saveEndpoint({ ...at("move-b", "anthropic-messages"), id, key: "key-for-b-messages" });
		await goesOnlyTo(id, "move-b", "key-for-b-messages");
		await moves.saveEndpoint({ ...at("move-b"), id, key: "key-for-b" });

		// The key's write fails on the way to C: C is kept, marked, and the key for B stays where it was, used for nothing.
		failing = "modify";
		try { await assert.rejects(moves.saveEndpoint({ ...at("move-c"), id, key: "key-for-c" }), /credential fixture write failed/); } finally { failing = undefined; }
		assert.equal(await key(id), "key-for-b");
		await goesOnlyTo(id, undefined);
		for (const back of ["move-b", "move-a"]) await refusedAsItWas({ ...at(back), id }, moveNeedsKey);
		await moves.saveEndpoint({ ...at("move-c"), id });
		await goesOnlyTo(id, undefined);
		assert.equal(await key(id), "key-for-b", "the key kept is not removed");
		await moves.saveEndpoint({ ...at("move-c"), id, key: "key-for-c" });
		await goesOnlyTo(id, "move-c", "key-for-c");
		// The row cannot be written: nothing has moved, and the key for C stays in use there.
		mkdirSync(`${file}.new`);
		try { await assert.rejects(moves.saveEndpoint({ ...at("move-a"), id, key: "key-for-a" })); } finally { rmSync(`${file}.new`, { recursive: true }); }
		await goesOnlyTo(id, "move-c", "key-for-c");
		step("moving back, a failed key write, a failed file write and a restart bring no earlier key back into use, and remove none");

		// An edit sent while another is being saved is held to what that one leaves, whether its key is written or not.
		for (const fails of [false, true]) {
			const pending = gate();
			writing = pending;
			const first = moves.saveEndpoint({ ...at("move-b"), id, key: "key-for-b" });
			const firstEnds = fails ? assert.rejects(first, /credential fixture write failed/) : first;
			const staleEnds = assert.rejects(moves.saveEndpoint({ ...at("move-c"), id, name: "Stale" }), { message: moveNeedsKey });
			try {
				await pending.started.promise;
				failing = fails ? "modify" : undefined;
			} finally { writing = undefined; pending.release.resolve(); }
			try { await firstEnds; } finally { failing = undefined; }
			await staleEnds;
			if (fails) await goesOnlyTo(id, undefined);
			else {
				await goesOnlyTo(id, "move-b", "key-for-b");
				await moves.saveEndpoint({ ...at("move-c"), id, key: "key-for-c" });
			}
		}
		await moves.saveEndpoint({ ...at("move-c"), id, key: "key-for-c" });
		// A model request begun before the endpoint moved goes with the address and key as they are now, or not at all where
		// the API style changed: never with one of the old and one of the new.
		for (const [to, api, newKey] of [["move-b", "openai-completions", "key-for-b"], ["move-b", "anthropic-messages", "key-for-b-messages"]] as const) {
			const pending = gate();
			reading = pending;
			const inFlight = run(moves, id, "m");
			try {
				await pending.started.promise;
				reading = undefined;
				await moves.saveEndpoint({ ...at(to, api), id, key: newKey });
			} finally { reading = undefined; pending.release.resolve(); }
			const answer = await inFlight;
			if (api === "openai-completions") assert.deepEqual(answer.sent, [["/move-b/v1/chat/completions", "Bearer key-for-b"]]);
			else {
				assert.match(answer.error, /This endpoint's API style changed before the request was sent, so nothing was sent\. Try again\./);
				assert.deepEqual(answer.sent, []);
			}
		}
		step("a stale edit beside another save is refused, and a request under way when the endpoint moves mixes no old key, address or API style with a new one");

		// With no key kept, it moves freely; none can be set by itself, and one saved with it stays where it was saved.
		const free = (await moves.saveEndpoint({ ...at("free-a"), name: "Free" })).id;
		touched.length = 0;
		await goesOnlyTo(free, "free-a");
		await moves.saveEndpoint({ ...at("free-b"), name: "Free", id: free });
		await goesOnlyTo(free, "free-b");
		assert.deepEqual(touched, [], "no key is written or removed");
		await assert.rejects(moves.setKey(free, "key-for-nowhere"), { message: keyAlone });
		assert.deepEqual(touched, []);
		await moves.saveEndpoint({ ...at("free-b"), name: "Free", id: free, key: "key-for-free-b" });
		await refusedAsItWas({ ...at("free-c"), name: "Free", id: free }, moveNeedsKey);
		await goesOnlyTo(free, "free-b", "key-for-free-b");

		// Removing the key is asked for by itself, and nothing goes with it meanwhile. One that fails leaves the endpoint used
		// for nothing; once it is done, the endpoint is keyless where it is and wherever it moves, whatever marks it had.
		const leaving = gate();
		clearing = leaving;
		const removal = assert.rejects(moves.logout(free));
		try {
			await leaving.started.promise;
			const during = await run(moves, free, "m");
			assert.match(during.error, /This endpoint's key is being changed\. Try again once it is saved\./);
			assert.deepEqual(during.sent, []);
			assert.equal(resultOf(await moves.refresh({ id: free }), free).why, waitFailed.why);
			await refusedAsItWas({ ...at("free-c"), name: "Free", id: free }, "This endpoint's key is being changed. Try again once it is saved.");
			failing = "delete";
		} finally { clearing = undefined; leaving.release.resolve(); }
		try { await removal; } finally { failing = undefined; }
		await goesOnlyTo(free, undefined);
		await refusedAsItWas({ ...at("free-c"), name: "Free", id: free }, moveNeedsKey);
		mkdirSync(`${file}.new`);
		try { await moves.logout(free); } finally { rmSync(`${file}.new`, { recursive: true }); }
		await goesOnlyTo(free, undefined);
		await moves.logout(free);
		assert.equal(await key(free), undefined);
		await goesOnlyTo(free, "free-b");
		await moves.saveEndpoint({ ...at("free-c"), name: "Free", id: free });
		await goesOnlyTo(free, "free-c");

		// A key removed as a move without one reads that it is kept: read again, none is, and the endpoint moves keyless.
		await moves.saveEndpoint({ ...at("free-c"), name: "Free", id: free, key: "key-for-free-c" });
		await goesOnlyTo(free, "free-c", "key-for-free-c");
		const passing = gate();
		reading = passing;
		const moving = moves.saveEndpoint({ ...at("free-a"), name: "Free", id: free });
		try {
			await passing.started.promise;
			reading = undefined;
			await moves.logout(free);
		} finally { reading = undefined; passing.release.resolve(); }
		await moving;
		await goesOnlyTo(free, "free-a");
		step("a keyless endpoint moves freely and stays usable, and only removing a kept key makes an endpoint keyless");

		// Over all of it, each key went only where it was saved for.
		const chatsAt = (path: string) => new RegExp(`^/${path}/v1/(models|chat/completions)$`);
		const owners: Record<string, RegExp> = {
			"key-for-a": chatsAt("move-a"), "key-for-b": chatsAt("move-b"), "key-for-b-messages": /^\/move-b\/v1\/(models|.*messages(\?.*)?)$/,
			"key-for-c": chatsAt("move-c"), "key-for-free-b": chatsAt("free-b"), "key-for-free-c": chatsAt("free-c"),
		};
		for (const a of asked) {
			for (const header of [a.headers.authorization, a.headers["x-api-key"]]) {
				if (header === undefined || header === "Bearer no-key") continue;
				const own = owners[String(header).replace(/^Bearer /, "")];
				assert.ok(own !== undefined && own.test(a.path), `a key went to ${a.path}`);
			}
		}
		step("no endpoint's key went to an address or API style it was not saved with");
	} finally {
		rmSync(movesHome, { recursive: true, force: true });
	}

	// An endpoint removed as its key is written or removed, then added again without a key at another address under the
	// same id (#1747): whatever lands late, fails or is cut off by a restart, the old key goes nowhere but its own address.
	const raceHome = mkdtempSync(join(tmpdir(), "pi2-lists-race-"));
	try {
		let writing: ReturnType<typeof gate> | undefined, clearing: ReturnType<typeof gate> | undefined;
		let failing = false;
		// As the Keychain's, a removal does not wait for a write begun before it.
		const keys = new class extends InMemoryCredentialStore {
			override async modify(...args: Parameters<InMemoryCredentialStore["modify"]>) {
				const pending = writing;
				if (pending !== undefined) {
					pending.started.resolve();
					await pending.release.promise;
				}
				return super.modify(...args);
			}

			override async delete(...args: Parameters<InMemoryCredentialStore["delete"]>) {
				const pending = clearing;
				if (pending !== undefined) {
					pending.started.resolve();
					await pending.release.promise;
				}
				if (failing) throw new Error("credential fixture removal failed");
				return super.delete(...args);
			}
		}();
		const openRaced = () => new Providers(raceHome, keys, () => "device", { builtins: standIns, hideNewModels: () => {} });
		let raced = openRaced();
		const id = "custom-raced", oldKey = "raced-old-fixture-key";
		const at = (path: string) => ({ name: "Raced", baseUrl: `${origin}/${path}/v1`, api: "openai-completions", models: [{ id: "m" }] });
		const keylessAtNew = async () => {
			assert.equal(await keys.read(id), undefined, "no key is left under the id");
			for (const restart of [false, true]) {
				if (restart) raced = openRaced();
				assert.deepEqual((await run(raced, id, "m")).sent, [["/race-new/v1/chat/completions", "Bearer no-key"]]);
				await raced.refresh({ id });
			}
		};
		const nothingSent = async (target: Providers) => {
			const before = asked.length;
			assert.match((await run(target, id, "m")).error, unconfirmedKey);
			await target.refresh({ id });
			assert.equal(asked.length, before, "neither a model request nor a refresh is sent");
		};
		asked.length = 0;

		// The key's write is held as the endpoint is removed: the removal waits for it, and then removes what it wrote.
		assert.equal((await raced.saveEndpoint({ ...at("race-old"), key: oldKey })).id, id);
		const late = gate();
		writing = late;
		const saving = raced.saveEndpoint({ ...at("race-old"), id, key: "raced-late-fixture-key" });
		let removing: Promise<void>;
		try {
			await late.started.promise;
			removing = raced.removeEndpoint(id);
			await assert.rejects(raced.setKey(id, "raced-lone-fixture-key"), { message: keyAlone });
			const beside = await raced.saveEndpoint(at("race-new"));
			assert.equal(beside.id, `${id}-2`, "the id is not free while its key is written");
			await raced.removeEndpoint(beside.id);
			await nothingSent(openRaced());
		} finally { writing = undefined; late.release.resolve(); }
		await saving;
		await removing!;
		await assert.rejects(raced.setKey(id, "raced-lone-fixture-key"), { message: `Unknown provider: ${id}` });
		assert.equal((await raced.saveEndpoint(at("race-new"))).id, id);
		await keylessAtNew();
		step("a key written late, as its endpoint is removed, is removed with it: the id given again without a key sends none, after a restart too");

		// The key's removal is held: the id is not free until it ends, so it never takes a new endpoint's key. An engine that
		// starts before it ended finds the old key with no endpoint, and clears it before the id is used again.
		await raced.saveEndpoint({ ...at("race-old"), id, key: oldKey });
		const slow = gate();
		clearing = slow;
		const removal = raced.removeEndpoint(id);
		try {
			await slow.started.promise;
			clearing = undefined;
			const beside = await raced.saveEndpoint({ ...at("race-new"), key: "raced-new-fixture-key" });
			assert.equal(beside.id, `${id}-2`, "nor while it is removed");
			assert.deepEqual((await run(raced, beside.id, "m")).sent, [["/race-new/v1/chat/completions", "Bearer raced-new-fixture-key"]]);
			await raced.removeEndpoint(beside.id);
			assert.equal(await keyIn(keys, id), oldKey);
			raced = openRaced();
			assert.equal((await raced.saveEndpoint(at("race-new"))).id, id);
			await keylessAtNew();
		} finally { clearing = undefined; slow.release.resolve(); }
		await removal;
		await keylessAtNew();

		// The same with the key's own removal (logout) held as the endpoint is removed.
		await raced.saveEndpoint({ ...at("race-old"), id, key: oldKey });
		const leaving = gate();
		clearing = leaving;
		const logout = raced.logout(id);
		try {
			await leaving.started.promise;
			clearing = undefined;
			await raced.removeEndpoint(id);
			const beside = await raced.saveEndpoint(at("race-new"));
			assert.equal(beside.id, `${id}-2`);
			await raced.removeEndpoint(beside.id);
		} finally { clearing = undefined; leaving.release.resolve(); }
		await logout;
		assert.equal((await raced.saveEndpoint(at("race-new"))).id, id);
		await keylessAtNew();
		step("an id is given to no new endpoint while its key is being removed, and one left by a restart part way is cleared first");

		// Neither removing the endpoint nor adding it again after a restart can remove the key: nothing is sent, until it can.
		await raced.saveEndpoint({ ...at("race-old"), id, key: oldKey });
		failing = true;
		try {
			await assert.rejects(raced.removeEndpoint(id), /credential fixture removal failed/);
			raced = openRaced();
			assert.equal((await raced.saveEndpoint(at("race-new"))).id, id);
		} finally { failing = false; }
		assert.equal(await keyIn(keys, id), oldKey);
		await nothingSent(raced);
		raced = openRaced();
		await nothingSent(raced);
		await raced.removeEndpoint(id);
		assert.equal((await raced.saveEndpoint(at("race-new"))).id, id);
		await keylessAtNew();
		for (const a of asked) {
			if (/raced-(old|late|lone)/.test(JSON.stringify(a.headers))) assert.ok(a.path.startsWith("/race-old/"), `an old key went to ${a.path}`);
		}
		step("a key that could not be removed with its endpoint goes nowhere under the id given again, after a restart too");
	} finally {
		rmSync(raceHome, { recursive: true, force: true });
	}

	// A key's write outlives the engine that began it, killed part way, and lands once the next has started and the endpoint
	// under its id is another, or the same with another key or none (#1747). A key is used only for the endpoint, as it is,
	// that it was saved with, never by the id it is stored under alone.
	const lateHome = mkdtempSync(join(tmpdir(), "pi2-lists-late-"));
	try {
		const file = join(lateHome, "endpoints.json");
		const id = "custom-late", oldKey = "late-old-fixture-key", newKey = "late-new-fixture-key", againKey = "late-again-fixture-key";
		// What the Keychain holds, as text, whatever engine runs. Each engine has a store of its own over it which, as
		// credentials.ts does, keeps what it read until it changes it itself.
		const kept = new Map<string, string>();
		let cutOff: ReturnType<typeof deferred<() => void>> | undefined;
		const openStore = (): CredentialStore => {
			const known = new Map<string, Credential | undefined>();
			const read = async (one: string) => {
				if (!known.has(one)) {
					const text = kept.get(one);
					known.set(one, text === undefined ? undefined : JSON.parse(text) as Credential);
				}
				return structuredClone(known.get(one));
			};
			return {
				read,
				list: async () => [],
				modify: async (one, change) => {
					const updated = await change(await read(one));
					if (updated === undefined) return read(one);
					const text = JSON.stringify(updated);
					if (cutOff !== undefined) {
						// Its engine never hears of it again.
						cutOff.resolve(() => { kept.set(one, text); });
						return new Promise<never>(() => {});
					}
					kept.set(one, text);
					known.set(one, structuredClone(updated));
					return updated;
				},
				delete: async (one) => {
					known.delete(one);
					kept.delete(one);
				},
			};
		};
		const logged: string[] = [];
		const openLate = () => new Providers(lateHome, openStore(), () => "device", { builtins: standIns, hideNewModels: () => {}, log: (...parts) => logged.push(parts.join(" ")) });
		let late = openLate();
		const at = (path: string, api = "openai-completions") => ({ name: "Late", baseUrl: `${origin}/${path}/v1`, api, models: [{ id: "m" }] });
		const stored = () => JSON.parse(readFileSync(file, "utf8")).find((e: { id: string }) => e.id === id) as Record<string, unknown>;
		/** Begins a save with a key, kills its engine as the key is written and starts the next: what lands that write. */
		const killedSaving = async (edit: Parameters<Providers["saveEndpoint"]>[0]) => {
			const pending = deferred<() => void>();
			cutOff = pending;
			void late.saveEndpoint(edit);
			const land = await pending.promise;
			cutOff = undefined;
			late = openLate();
			return land;
		};
		/** A model request and a refresh both go to `path` in `api`, with `key` or without one. */
		const sends = async (path: string, api: string | undefined, key: string | undefined, what: string) => {
			const before = asked.length;
			await run(late, id, "m");
			await late.refresh({ id });
			const requests = asked.slice(before);
			const chatPath = api === "anthropic-messages" ? /\/messages(\?.*)?$/ : /\/chat\/completions$/;
			assert.ok(requests.some((a) => chatPath.test(a.path)) && requests.some((a) => a.path.endsWith("/models")), `${what}: ${JSON.stringify(requests.map((a) => a.path))}`);
			for (const a of requests) {
				assert.ok(a.path.startsWith(`/${path}/v1/`) && (a.path.endsWith("/models") || chatPath.test(a.path)), `${what}: ${a.path}`);
				const header = a.headers["x-api-key"] ?? a.headers.authorization;
				const carried = header === undefined ? undefined : String(header).replace(/^Bearer /, "");
				assert.equal(carried, key ?? (a.path.endsWith("/models") ? undefined : "no-key"), `${what}: ${a.path}`);
			}
		};
		/** Neither goes anywhere, each says why, settings ask for the key, and none of it says what the key is for. */
		const refuses = async (what: string) => {
			const before = asked.length;
			const answer = await run(late, id, "m");
			assert.ok(answer.error.includes(unmatchedKeyWhy), `${what}: ${answer.error}`);
			const refreshed = await late.refresh({ id });
			assert.deepEqual(resultOf(refreshed, id), { id, name: "Late", asked: null, outcome: "failed", added: [], unplaced: [], why: unmatchedKeyWhy }, what);
			await late.refreshStored();
			assert.deepEqual(asked.slice(before).filter((a) => a.path.startsWith("/late-")), [], `${what}: nothing is sent`);
			const rows = await late.listProviders();
			assert.equal(rows.find((p) => p.id === id)?.endpoint?.keyNeedsEntry, true, `${what}: settings ask for it`);
			const binding = stored().keyBinding;
			const said = JSON.stringify([rows, refreshed, answer]);
			for (const text of ["keyBinding", "boundTo", "fixture-key", ...(typeof binding === "string" && binding !== "" ? [binding] : [])]) assert.ok(!said.includes(text), `${what}: ${text} is shown`);
		};
		asked.length = 0;

		const reused = (edit: Parameters<Providers["saveEndpoint"]>[0]) => async () => {
			await late.removeEndpoint(id);
			const made = await late.saveEndpoint(edit);
			assert.equal(made.id, id, "the id is given again");
			assert.ok(!Object.hasOwn(made, "keyBinding"));
		};
		const cases: { what: string; change: () => Promise<unknown>; path: string; api?: string; key?: string }[] = [
			{ what: "added again without a key at another address", change: reused(at("late-b")), path: "late-b" },
			{ what: "added again without a key in another API style", change: reused(at("late-a", "anthropic-messages")), path: "late-a", api: "anthropic-messages" },
			{ what: "added again without a key where it was", change: reused(at("late-a")), path: "late-a" },
			{ what: "added again with a key at another address", change: reused({ ...at("late-b"), key: newKey }), path: "late-b", key: newKey },
			{ what: "moved to another address with its key", change: () => late.saveEndpoint({ ...at("late-b"), id, key: newKey }), path: "late-b", key: newKey },
			{ what: "given another API style with its key", change: () => late.saveEndpoint({ ...at("late-a", "anthropic-messages"), id, key: newKey }), path: "late-a", api: "anthropic-messages", key: newKey },
			{ what: "given another key where it was", change: () => late.saveEndpoint({ ...at("late-a"), id, key: newKey }), path: "late-a", key: newKey },
			{ what: "its key removed", change: () => late.logout(id), path: "late-a" },
		];
		for (const { what, change, path, api, key } of cases) {
			const land = await killedSaving({ ...at("late-a"), key: oldKey });
			const first = stored().keyBinding;
			assert.equal(kept.size, 0, "the key has not landed");
			assert.equal(stored().keyUnconfirmed, true);
			await change();
			assert.ok(!Object.hasOwn(stored(), "keyUnconfirmed"));
			assert.notEqual(stored().keyBinding, first, `${what}: no key from before is for it`);
			await sends(path, api, key, `${what}, before the old key lands`);
			land();
			assert.equal(JSON.parse(kept.get(id)!).key, oldKey, "it lands over what was there");
			await sends(path, api, key, `${what}, with what this engine read before`);
			late = openLate();
			await refuses(`${what}, after a restart`);
			// An edit that changes neither leaves it so; its key entered again, or the endpoint made again without one, is the way back.
			await late.saveEndpoint({ ...at(path, api), id });
			await refuses(`${what}, edited without a key`);
			await late.saveEndpoint({ ...at(path, api), id, key: againKey });
			for (const restart of [false, true]) {
				if (restart) late = openLate();
				await sends(path, api, againKey, `${what}, its key entered again`);
			}
			land();
			late = openLate();
			await refuses(`${what}, landed once more`);
			await reused(at(path, api))();
			for (const restart of [false, true]) {
				if (restart) late = openLate();
				await sends(path, api, undefined, `${what}, made again without a key`);
			}
			await late.removeEndpoint(id);
			assert.equal(kept.size, 0);
		}
		assert.ok(!JSON.stringify(asked.map((a) => a.headers)).includes(oldKey), "the late key went nowhere");
		step("a key's write that lands after a restart is used for no endpoint but the one it was saved with, whatever has its id by then");

		// What is stored must say the endpoint exactly. Damaged, or saying another, it is not read as a key from before keys
		// said so, nor passed over for none; and an endpoint saved since they do takes none that does not say.
		await late.saveEndpoint({ ...at("late-a"), key: newKey });
		const whole = JSON.parse(kept.get(id)!) as { type: string; key: string; boundTo: Record<string, unknown> };
		const boundRow = stored();
		assert.deepEqual(whole, { type: "api_key", key: newKey, boundTo: { v: 1, api: "openai-completions", baseUrl: `${origin}/late-a/v1`, binding: boundRow.keyBinding } });
		const { v: _v, ...unversioned } = whole.boundTo;
		const damaged: [string, unknown][] = [
			...[null, "late-a", 1, [], {}, unversioned, { ...whole.boundTo, v: 2 }, { ...whole.boundTo, more: true }, { ...whole.boundTo, binding: "" }, { ...whole.boundTo, binding: null },
				{ ...whole.boundTo, api: "openai-responses" }, { ...whole.boundTo, baseUrl: `${origin}/late-b/v1` }, { ...whole.boundTo, baseUrl: `${origin}/late-a/v1/` }]
				.map((boundTo): [string, unknown] => [`said to be for ${JSON.stringify(boundTo)}`, { ...whole, boundTo }]),
			["no key", { type: "api_key", boundTo: whole.boundTo }],
			["an empty key", { ...whole, key: "" }],
			["a key with something else beside it", { type: "api_key", key: newKey, bound: whole.boundTo }],
		];
		const untagged = { type: "api_key", key: newKey };
		const opened = (row: Record<string, unknown>, credential?: unknown) => {
			writeFileSync(file, JSON.stringify([row]));
			if (credential === undefined) kept.delete(id);
			else kept.set(id, JSON.stringify(credential));
			late = openLate();
		};
		const otherBinding = "00000000-0000-4000-8000-000000000000";
		for (const [what, credential] of [...damaged, ["for an earlier save", { ...whole, boundTo: { ...whole.boundTo, binding: otherBinding } }], ["a key that does not say", untagged]] as [string, unknown][]) {
			opened(boundRow, credential);
			await refuses(what);
		}
		// A sign-in is no endpoint's key, whatever it says: pi-ai stops the request itself, and pi² the refresh.
		opened(boundRow, { type: "oauth", access: "late-access-fixture-key", refresh: "r", expires: 1, boundTo: whole.boundTo });
		assert.deepEqual((await run(late, id, "m")).sent, []);
		assert.equal(resultOf(await late.refresh({ id }), id).why, unmatchedKeyWhy);
		opened(boundRow, whole);
		await sends("late-a", undefined, newKey, "the key it was saved with");
		for (const keyBinding of [null, 5, "", "malformed-binding", true, {}]) {
			const what = `a row whose id for its key is ${JSON.stringify(keyBinding)}`;
			for (const credential of [whole, untagged]) {
				opened({ ...boundRow, keyBinding }, credential);
				await refuses(what);
			}
			opened({ ...boundRow, keyBinding });
			await sends("late-a", undefined, undefined, `${what}, with no key kept`);
		}
		step("a key that is damaged, says another endpoint or does not say is refused for an endpoint saved since keys do");

		// From an earlier pi²: the row and the key say nothing, and go on together where they are, through an ordinary edit too.
		const { keyBinding: _keyBinding, ...earlierRow } = boundRow;
		for (const [what, credential] of damaged) {
			opened(earlierRow, credential);
			await refuses(`an earlier row, ${what}`);
		}
		opened(earlierRow, whole);
		await sends("late-a", undefined, newKey, "a row an earlier pi² wrote again, with a key saved for its address");
		opened(earlierRow, untagged);
		await sends("late-a", undefined, newKey, "an earlier pi²'s row and key");
		await late.saveEndpoint({ ...at("late-a"), id });
		assert.ok(!Object.hasOwn(stored(), "keyBinding"));
		late = openLate();
		await sends("late-a", undefined, newKey, "edited without a key");
		await assert.rejects(late.saveEndpoint({ ...at("late-a", "anthropic-messages"), id }), { message: moveNeedsKey });
		await late.saveEndpoint({ ...at("late-b"), id, key: againKey });
		await sends("late-b", undefined, againKey, "moved with its key");
		kept.set(id, JSON.stringify(untagged));
		late = openLate();
		await refuses("once moved, an earlier pi²'s write landing late");
		// One with no key, moved without one, is given an id too.
		opened(earlierRow);
		await sends("late-a", undefined, undefined, "an earlier pi²'s row with no key");
		await late.saveEndpoint({ ...at("late-b"), id });
		kept.set(id, JSON.stringify(untagged));
		late = openLate();
		await refuses("moved without a key, an earlier pi²'s write landing late");
		step("an earlier pi²'s key stays in use at the address and API style it has, and nowhere once the endpoint has moved");

		// A restore keeps the key where the data folder has the endpoint alike, so the row goes by the data folder's id for it.
		const rowsOf = (row: Record<string, unknown>) => JSON.stringify([row]);
		const earlierSave = { ...boundRow, name: "Late", keyBinding: otherBinding };
		assert.equal(restoredEndpoints(rowsOf(boundRow), rowsOf(boundRow)), rowsOf(boundRow), "alike, it is put back byte for byte");
		for (const incoming of [earlierSave, earlierRow]) {
			const restored = JSON.parse(restoredEndpoints(rowsOf(incoming), rowsOf(boundRow)));
			assert.deepEqual(restored, [boundRow]);
			opened(restored[0], whole);
			await sends("late-a", undefined, newKey, "restored where it was");
			opened(restored[0], untagged);
			await refuses("restored where it was, an earlier pi²'s write landing late");
		}
		assert.deepEqual(JSON.parse(restoredEndpoints(rowsOf(boundRow), rowsOf(earlierRow))), [earlierRow]);
		assert.deepEqual(JSON.parse(restoredEndpoints(rowsOf(boundRow), rowsOf({ ...boundRow, baseUrl: `${origin}/late-b/v1` }))), [{ ...boundRow, keyRestored: true }]);
		step("a restored endpoint goes by what the data folder's key was saved with, not by the backup's");

		for (const text of [origin, "fixture-key", "boundTo", "keyBinding", String(boundRow.keyBinding)]) assert.ok(!logged.join("\n").includes(text), "nothing of it is logged");
	} finally {
		rmSync(lateHome, { recursive: true, force: true });
	}

	// Fetch Models From Server, with a key typed in the editor (#1747): it goes to the address typed and no further, and no
	// error repeats the address, where a redirect points, the key, or the server's words.
	const typedKey = "typed-probe-fixture-key";
	optionsModels = [{ id: "probed" }];
	asked.length = 0;
	assert.deepEqual(await providers.probeEndpoint(` ${origin}/options/v1/ `, ` ${typedKey} `), ["probed"]);
	assert.deepEqual(await providers.probeEndpoint(`${origin}/options/v1`), ["probed"]);
	optionsModels = [];
	assert.deepEqual(asked.map((a) => [a.path, a.headers.authorization, a.headers["x-api-key"]]), [["/options/v1/models", `Bearer ${typedKey}`, typedKey], ["/options/v1/models", undefined, undefined]]);
	for (const status of [300, 301, 302, 303, 304, 307, 308]) {
		for (const key of [typedKey, undefined]) {
			asked.length = 0;
			await assert.rejects(providers.probeEndpoint(`${origin}/probe-redirect-${status}/v1`, key), { message: "The server sent pi² to another address, which pi² does not follow. Enter the address the server itself answers at." });
			assert.deepEqual(asked.map((a) => a.path), [`/probe-redirect-${status}/v1/models`], `a ${status} is not followed`);
		}
	}
	await assert.rejects(providers.probeEndpoint(`${origin}/probe-refuse/v1`, typedKey), { message: "The server answered 403 when asked for its models." });
	await assert.rejects(providers.probeEndpoint(`${origin}/keyless/v1`, typedKey), { message: "The server listed no models." });
	// fetch itself refuses each of these before anything is sent, quoting the address or the key in its own error.
	asked.length = 0;
	for (const [address, key] of [[`${origin.replace("//", `//person:${pathSecret}@`)}/options/v1`, typedKey], [`${origin}/options/v1`, `${typedKey}\nsecond line`]] as const) {
		await assert.rejects(providers.probeEndpoint(address, key), { message: "Could not reach the server at this base URL. Check the address and the key, and that the server is running." });
	}
	assert.deepEqual(asked, []);
	step("a typed key is sent to the address typed alone: no redirect is followed, and no error repeats the key or an address");
} finally {
	standIn.close();
}

// A model request to an endpoint follows no redirect (#1747), in any API style. No request leaves this process, even if
// the code under test fails: each is answered by a made-up fetch, given with the request, and the global one is replaced
// for as long as this runs. The addresses are this Mac's own, by number, on ports fetch itself refuses to connect to.
await test("an endpoint's model requests follow no redirect, and are otherwise streamed, timed out and stopped as before", { timeout: 60_000 }, async (t) => {
	const base = "https://127.0.0.1:1/v1", key = "redirect-fixture-key", prompt = "redirect-fixture-prompt", words = "redirect-fixture-page";
	const refusal = "The server sent pi² to another address, which pi² does not follow, so nothing was sent there. Enter the address the server itself answers at on the Mac, in Settings › Providers.";
	const elsewhere = [`https://127.0.0.1:7/taken?track=${querySecret}`, `http://127.0.0.1:1/taken?track=${querySecret}`, `/taken?track=${querySecret}`];
	const context = { messages: [{ role: "user" as const, content: prompt, timestamp: 0 }] };
	type Fetch = typeof globalThis.fetch;
	const sent: { url: string; redirect: string | undefined; keyed: boolean; prompted: boolean }[] = [];
	/** Answers as told and, as the real one does unless asked not to, sends the request on where a redirect points. */
	const madeUp = (answer: (signal: AbortSignal) => Response | Promise<Response>): Fetch => async (input, init) => {
		const request = {
			url: input instanceof Request ? input.url : String(input), redirect: init?.redirect,
			keyed: JSON.stringify([...new Headers(init?.headers)]).includes(key), prompted: String(init?.body).includes(prompt),
		};
		sent.push(request);
		assert.ok(init?.signal, "the request can be stopped");
		const response = await answer(init.signal);
		const location = response.headers.get("location");
		if (location === null || init.redirect === "manual") return response;
		sent.push({ ...request, url: new URL(location, request.url).href });
		return new Response(words);
	};
	const events = (...all: object[]) => all.map((event) => `${"type" in event ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`).join("");
	const chunk = (delta: object, finish_reason: string | null) => ({ id: "answer", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason }] });
	const item = (content: object[]) => ({ type: "message", id: "item", role: "assistant", content });
	/** Each API style's path, and an answer of "Hello" in two parts: up to the word, and the end. */
	const styles = {
		"openai-completions": { path: "/chat/completions", parts: [events(chunk({ role: "assistant", content: "Hello" }, null)), `${events(chunk({}, "stop"))}data: [DONE]\n\n`] },
		"openai-responses": { path: "/responses", parts: [
			events({ type: "response.created", response: { id: "answer" } }, { type: "response.output_item.added", output_index: 0, item: item([]) }, { type: "response.output_text.delta", output_index: 0, delta: "Hello" }),
			events({ type: "response.output_item.done", output_index: 0, item: item([{ type: "output_text", text: "Hello" }]) }, { type: "response.completed", response: { id: "answer", status: "completed", output: [] } }),
		] },
		"anthropic-messages": { path: "/v1/messages", parts: [
			events({ type: "message_start", message: { id: "answer", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } }),
			events({ type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }, { type: "message_stop" }),
		] },
	};
	/** A 200 whose end comes only once `end` settles, and which fails, as a real one does, when its request is stopped. */
	const streamed = ([first, last]: string[], end: Promise<void>) => (signal: AbortSignal) => {
		const bytes = new TextEncoder();
		return new Response(new ReadableStream<Uint8Array>({
			start: (controller) => {
				controller.enqueue(bytes.encode(first));
				let stopped = false;
				signal.addEventListener("abort", () => { stopped = true; controller.error(signal.reason); }, { once: true });
				void end.then(() => {
					if (stopped) return;
					controller.enqueue(bytes.encode(last));
					controller.close();
				});
			},
		}), { status: 200, headers: { "content-type": "text/event-stream" } });
	};

	const realFetch = globalThis.fetch;
	const strays: string[] = [];
	const noFetch: Fetch = async (input) => {
		strays.push(input instanceof Request ? input.url : String(input));
		throw new Error("fixture: no request may leave this test");
	};
	globalThis.fetch = noFetch;
	try {
		const redirectHome = join(home, "redirects");
		mkdirSync(redirectHome);
		const keys = new InMemoryCredentialStore();
		const opened = new Providers(redirectHome, keys, () => "device", { builtins: standIns });
		// As the engine asks: through what tells a refusal from a network that is away, which is waited for and tried again.
		const models = noticingRefusals(opened.models);
		for (const [api, { path, parts }] of Object.entries(styles)) {
			const { id } = await opened.saveEndpoint({ name: `Redirect ${api}`, baseUrl: base, api, models: [{ id: "m" }], key });
			const model = opened.models.getModel(id, "m")!;
			const asks = {
				stream: (options: { fetch: Fetch; maxRetries?: number; signal?: AbortSignal; timeoutMs?: number }) => models.stream(model, context, options),
				streamSimple: (options: { fetch: Fetch; maxRetries?: number; signal?: AbortSignal; timeoutMs?: number }) => models.streamSimple(model, context, options),
			};
			const only = [{ url: `${base}${path}`, redirect: "manual", keyed: true, prompted: true }];
			/** The Anthropic SDK adds a `/v1` and a query of its own to the address; the query is not compared. */
			const asked = () => sent.map((request) => ({ ...request, url: request.url.replace(/\?beta=true$/, "") }));
			const refused = (answer: { stopReason: string; errorMessage?: string; content: unknown[] }, status: number, what: string) => {
				assert.deepEqual(asked(), only, `${what}: one request, to the endpoint alone`);
				assert.equal(answer.stopReason, "error", what);
				assert.equal(answer.errorMessage, `${api === "openai-responses" ? `${id} API error (${status}): ` : ""}${status} ${refusal}`, what);
				assert.deepEqual(answer.content, [], what);
				for (const text of ["127.0.0.1", "taken", querySecret, key, prompt, words]) assert.ok(!JSON.stringify(answer).includes(text), `${what}: ${text} is repeated`);
			};
			await t.test(`${api}: a redirect is refused, whatever its status and wherever it points`, async () => {
				for (const status of [301, 302, 303, 307, 308]) {
					for (const location of elsewhere) {
						for (const [call, ask] of Object.entries(asks)) {
							const what = `${call}, ${status} to ${location}`;
							sent.length = 0;
							let dropped = 0;
							const page = () => new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(new TextEncoder().encode(words)), cancel: () => { dropped++; } });
							// It asks for the request again, which pi² does not send either.
							const answer = await ask({ maxRetries: 2, fetch: madeUp(() => new Response(page(), { status, headers: { location, "x-should-retry": "true", "retry-after-ms": "1" } })) }).result();
							refused(answer, status, what);
							assert.equal(dropped, 1, `${what}: its body is let go`);
							assert.equal(isRetryableAssistantError(answer), false, `${what}: not tried again`);
							assert.equal(transportFailureOf(answer), undefined, `${what}: nor waited for as a network that is away`);
						}
					}
				}
				// Asked with no fetch given, the global one is held to the same.
				sent.length = 0;
				globalThis.fetch = madeUp(() => new Response(null, { status: 307, headers: { location: elsewhere[0]! } }));
				try { refused(await opened.models.complete(model, context), 307, "no fetch given"); } finally { globalThis.fetch = noFetch; }
			});
			await t.test(`${api}: an answer is streamed as it comes, and a request times out and is stopped`, async () => {
				for (const [call, ask] of Object.entries(asks)) {
					for (const stops of [false, true]) {
						const end = deferred<void>(), stop = new AbortController();
						sent.length = 0;
						const stream = ask({ fetch: madeUp(streamed(parts, end.promise)), signal: stop.signal });
						let said = "";
						for await (const event of stream) {
							if (event.type !== "text_delta") continue;
							said += event.delta;
							// The rest is sent, or the request stopped, only once its first word has been passed on.
							if (stops) stop.abort();
							else end.resolve();
						}
						const answer = await stream.result();
						assert.equal(said, "Hello", call);
						assert.equal(answer.stopReason, stops ? "aborted" : "stop", `${call}: ${answer.errorMessage ?? ""}`);
						assert.deepEqual(asked(), only, call);
					}
					sent.length = 0;
					const silent = madeUp((signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
					const late = await ask({ fetch: silent, timeoutMs: 20 }).result();
					assert.equal(late.stopReason, "error", call);
					assert.match(late.errorMessage ?? "", /timed out/i, call);
					assert.deepEqual(asked(), only, call);
				}
			});
		}
		await t.test("a built-in provider's requests are as they were", async () => {
			await keys.modify("openai", async () => ({ type: "api_key", key }));
			sent.length = 0;
			const answer = await models.streamSimple(opened.models.getModel("openai", "gpt-6.1-sol")!, context, { fetch: madeUp(streamed(styles["openai-responses"].parts, Promise.resolve())) }).result();
			assert.equal(answer.stopReason, "stop", answer.errorMessage ?? "");
			assert.deepEqual(sent.map((request) => request.redirect), [undefined]);
		});
		assert.deepEqual(strays, [], "nothing was asked but through the made-up fetch");
	} finally {
		globalThis.fetch = realFetch;
	}
});
